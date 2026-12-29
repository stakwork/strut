import type { CardField, EditableField, ProposalDescription } from "./core.js";

/**
 * The CARD of a proposal (specs/API.md §12): what a person decides on, as
 * data a host draws without knowing the step — a title, an optional summary,
 * up to 12 label/value fields, the button labels, and `full`: true when the
 * fields cover everything that will run (nothing cut, no key left out).
 * Minimal by default: a host shows the title (the headline), the summary
 * (one short line) and the `danger` fields (what fails or is lost), and
 * folds every other field under Details.
 * Computed once at proposal time (proposals.ts `proposeCall`) from the
 * step's `describe`, else a table below, else the step's input. The model's
 * `rationale` is never in it.
 */

export type { CardField, EditableField };

export interface ProposalCard {
  v: 1;
  title: string;
  summary?: string;
  fields: CardField[];
  actions: { accept: string; reject: string };
  full: boolean;
  /** Ready-to-edit inline fields for Edit & Accept (un-clamped). */
  editable?: EditableField[];
}

export const CARD_MAX_FIELDS = 12;
export const CARD_MAX_VALUE = 500;
/** Diff fields carry unified hunks with surrounding context, so they need a larger cap than plain values. */
export const CARD_MAX_DIFF_VALUE = 4000;
const CUT = "… (see full input)";
const LCS_MAX_CELLS = 4_000_000;

/** A value as a field's text: strings as they are, the rest as JSON. */
export function valueText(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/** `value` cut to the cap, with the marker; `cut` says whether it was. */
export function cutValue(value: string, marker = CUT, max = CARD_MAX_VALUE): { value: string; cut: boolean } {
  if (value.length <= max) return { value, cut: false };
  return { value: value.slice(0, max - marker.length).trimEnd() + marker, cut: true };
}

type DiffOp = { op: "same" | "add" | "del"; text: string; a?: number; b?: number };

/** Compute a folded unified diff between two texts, with nearest markdown heading context on each hunk header. */
export function formatDiff(before: string | undefined, after: string | undefined, opts?: { context?: number }): string {
  const context = opts?.context ?? 3;
  const a = before ? before.replace(/\r\n/g, "\n").split("\n") : [];
  const b = after ? after.replace(/\r\n/g, "\n").split("\n") : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  if (start === endA && start === endB) return "";

  const ops: DiffOp[] = [];
  for (let i = 0; i < start; i++) ops.push({ op: "same", text: a[i]!, a: i + 1, b: i + 1 });
  const ma = a.slice(start, endA);
  const mb = b.slice(start, endB);
  if (ma.length * mb.length > LCS_MAX_CELLS) {
    ma.forEach((t, i) => ops.push({ op: "del", text: t, a: start + i + 1 }));
    mb.forEach((t, j) => ops.push({ op: "add", text: t, b: start + j + 1 }));
  } else {
    const n = ma.length;
    const m = mb.length;
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i]![j] = ma[i] === mb[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && ma[i] === mb[j]) {
        ops.push({ op: "same", text: ma[i]!, a: start + i + 1, b: start + j + 1 });
        i++;
        j++;
      } else if (i < n && (j >= m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
        ops.push({ op: "del", text: ma[i]!, a: start + i + 1 });
        i++;
      } else {
        ops.push({ op: "add", text: mb[j]!, b: start + j + 1 });
        j++;
      }
    }
  }
  const shift = endA - start - (endB - start);
  for (let i = endA; i < a.length; i++) ops.push({ op: "same", text: a[i]!, a: i + 1, b: i + 1 - shift });

  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((l, i) => {
    if (l.op === "same") return;
    for (let k = Math.max(0, i - context); k <= Math.min(ops.length - 1, i + context); k++) keep[k] = true;
  });

  const headingBefore = (idx: number): string => {
    for (let k = idx; k >= 0; k--) {
      const t = ops[k]!.text.trim();
      if (/^#{1,6}\s+\S/.test(t)) return t;
    }
    return "";
  };

  const out: string[] = [];
  let i = 0;
  while (i < ops.length) {
    if (!keep[i]) {
      i++;
      continue;
    }
    const hunkStart = i;
    const hunk: DiffOp[] = [];
    while (i < ops.length && keep[i]) hunk.push(ops[i++]!);
    const firstA = hunk.find((l) => l.a !== undefined)?.a ?? (hunkStart === 0 ? 0 : 1);
    const firstB = hunk.find((l) => l.b !== undefined)?.b ?? (hunkStart === 0 ? 0 : 1);
    const countA = hunk.filter((l) => l.op !== "add").length;
    const countB = hunk.filter((l) => l.op !== "del").length;
    const heading = headingBefore(hunkStart);
    out.push(`@@ -${firstA},${countA} +${firstB},${countB} @@${heading ? ` ${heading}` : ""}`);
    for (const l of hunk) {
      const prefix = l.op === "add" ? "+" : l.op === "del" ? "-" : " ";
      out.push(`${prefix}${l.text}`);
    }
  }
  return out.join("\n");
}

/** One field per top-level key of an object (keys with no value left out). */
export function objectFields(obj: unknown, opts: { skip?: readonly string[] } = {}): CardField[] {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return [];
  const out: CardField[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (v === undefined || opts.skip?.includes(k)) continue;
    out.push({ label: k, value: valueText(v), ...(typeof v === "object" && v !== null ? { kind: "code" as const } : {}) });
  }
  return out;
}

/** The fields under the caps; `full` false when any value was cut or any
 *  field dropped. */
export function clampFields(fields: CardField[]): { fields: CardField[]; full: boolean } {
  let full = fields.length <= CARD_MAX_FIELDS;
  const out = fields.slice(0, CARD_MAX_FIELDS).map((f) => {
    const c = cutValue(f.value, CUT, f.kind === "diff" ? CARD_MAX_DIFF_VALUE : CARD_MAX_VALUE);
    if (c.cut) full = false;
    return { ...f, value: c.value };
  });
  return { fields: out, full };
}

export interface BuildCardArgs {
  input: unknown;
  /** The record's title: describe's, else the description's first sentence. */
  title: string;
  summary?: string;
  described?: ProposalDescription;
}

export function buildCard(a: BuildCardArgs): ProposalCard {
  const d = a.described;
  // The generic card: every top-level key of the parsed input.
  const generic: CardField[] =
    typeof a.input === "object" && a.input !== null && !Array.isArray(a.input)
      ? objectFields(a.input)
      : a.input === undefined
        ? []
        : [{ label: "input", value: valueText(a.input), kind: "code" }];
  const clamped = clampFields(d?.fields ?? generic);
  return {
    v: 1,
    title: a.title,
    ...(a.summary ? { summary: a.summary } : {}),
    fields: clamped.fields,
    actions: d?.actions ?? { accept: "Accept", reject: "Reject" },
    full: clamped.full && d?.full !== false,
    ...(d?.editable?.length ? { editable: d.editable } : {}),
  };
}
