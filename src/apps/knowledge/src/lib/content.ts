// Pure detection and structure helpers for rendering Markdown and JSON
// properties from graph nodes in Artifact Design Style (tested in knowledge.test.ts).

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Parse a JS object/array or a JSON-encoded object/array string; returns `{ ok: false }` for scalars or invalid JSON. */
export function parseJsonValue(value: unknown): { ok: true; data: Record<string, unknown> | unknown[] } | { ok: false } {
  if (isPlainObject(value) || Array.isArray(value)) {
    return { ok: true, data: value };
  }
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  if (!((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))) {
    return { ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainObject(parsed) || Array.isArray(parsed)) {
      return { ok: true, data: parsed };
    }
  } catch {
    // Not valid JSON.
  }
  return { ok: false };
}

/** True when a string contains Markdown structure worth rendering through DocumentView rather than plain text. */
export function looksLikeMarkdown(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^#{1,6}\s+\S/m.test(trimmed)) return true;
  if (/```[\s\S]*?```/.test(trimmed)) return true;
  if (/^\s*[-*+]\s+\S/m.test(trimmed)) return true;
  if (/^\s*\d+\.\s+\S/m.test(trimmed)) return true;
  if (/^\s*>\s+\S/m.test(trimmed)) return true;
  if (/\|[^\n]+\|\s*\n\s*\|[\s:|-]+\|/.test(trimmed)) return true;
  if (/\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)/.test(trimmed)) return true;
  if (/\*\*[^*\n]+\*\*/.test(trimmed)) return true;
  if (/`[^`\n]+`/.test(trimmed)) return true;
  if (/\n\s*\n/.test(trimmed)) return true;
  return false;
}

/** Whether a node attribute should be displayed as a full-width rich block (JSON or Markdown) rather than an inline scalar. */
export function isRichAttribute(raw: unknown): "json" | "markdown" | null {
  if (parseJsonValue(raw).ok) return "json";
  if (typeof raw === "string" && looksLikeMarkdown(raw)) return "markdown";
  return null;
}

function isScalarCell(v: unknown): boolean {
  return v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

/** When an array holds 2+ plain objects with 1–6 scalar columns, return the ordered column keys for a clean table. */
export function uniformTableColumns(items: readonly unknown[]): string[] | null {
  if (items.length < 2) return null;
  const cols: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!isPlainObject(item)) return null;
    for (const [k, v] of Object.entries(item)) {
      if (!isScalarCell(v)) return null;
      if (!seen.has(k)) {
        seen.add(k);
        cols.push(k);
        if (cols.length > 6) return null;
      }
    }
  }
  return cols.length > 0 ? cols : null;
}

/** True for an http(s) URL string safe to open via the host. */
export function isHttpUrl(text: string): boolean {
  return /^https?:\/\/\S+$/.test(text.trim());
}
