// Format raw JSON and markup (HTML/XML, Markdown) into clean, human-readable
// text for node labels, properties, bodies, and details. Pure, no DOM.

const MAX_DEPTH = 6;

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  copy: "©",
};

/** Decode named and numeric HTML character references. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) {
      const cp = parseInt(code.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (code.startsWith("#")) {
      const cp = parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    return HTML_ENTITIES[code.toLowerCase()] ?? match;
  });
}

/** Turn a snake_case, kebab-case, or camelCase key into readable words. */
export function humanizeKey(key: string, capitalize = false): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!spaced) return key;
  // Lowercase non-acronym words so `pullNumber` becomes `pull number`, preserving `URL`, `ID`, `HTML`.
  const words = spaced.split(" ").map((w) => (/^[A-Z]{2,}$/.test(w) ? w : w.toLowerCase()));
  const joined = words.join(" ");
  return capitalize ? joined.charAt(0).toUpperCase() + joined.slice(1) : joined;
}

/** Strip HTML/XML tags and decode entities into clean text. */
function stripHtml(text: string, multiline: boolean): string {
  if (!text.includes("<") && !text.includes("&")) return text;
  let s = text;
  if (s.includes("<")) {
    // Drop script/style blocks completely.
    s = s.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
    // Drop HTML comments.
    s = s.replace(/<!--[\s\S]*?-->/g, " ");
    // Replace line breaks and closing block tags with newlines (multiline) or spaces (inline).
    const sep = multiline ? "\n" : " ";
    s = s.replace(/<br\s*\/?>|<hr\b[^>]*\/?>/gi, sep);
    s = s.replace(/<\/(?:p|div|section|article|header|footer|main|aside|nav|blockquote|pre|tr|table|thead|tbody|ul|ol|li|dl|dt|dd|h[1-6])\s*>/gi, sep);
    // Strip remaining HTML/XML tags (must start with a letter so `a < b` is untouched).
    s = s.replace(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*?)?\/?>/g, "");
  }
  if (s.includes("&")) s = decodeEntities(s);
  return s;
}

/** Strip Markdown syntax into plain human-readable text for inline/plain contexts. */
function stripMarkdown(text: string, multiline: boolean): string {
  let s = text;
  // Fenced code blocks: keep inner content without backtick fences.
  s = s.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, body: string) => (multiline ? body.trim() : body.replace(/\s+/g, " ").trim()));
  // Images: ![alt](url) -> alt
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Links: [label](url) -> label
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // Reference links: [label][ref] -> label
  s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  // Inline code: `code` -> code
  s = s.replace(/`([^`]+)`/g, "$1");
  // Bold / italic / strikethrough (bounded for `_` so snake_case identifiers stay intact).
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/__([^_]+)__/g, "$1");
  s = s.replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, "$1$2");
  s = s.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1$2");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  // Line-level markdown: headings, blockquotes, horizontal rules, list bullets.
  s = s
    .split("\n")
    .map((line) => {
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) return "";
      let l = line.replace(/^\s{0,3}#{1,6}\s+/, "");
      l = l.replace(/^\s*>\s?/, "");
      l = l.replace(/^\s*[-*+]\s+/, multiline ? "• " : "");
      return l;
    })
    .join("\n");
  return s;
}

function cleanWhitespace(text: string, multiline: boolean): string {
  if (!multiline) return text.replace(/\s+/g, " ").trim();
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isEmptyValue(v: unknown): boolean {
  if (v === null || v === undefined || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (isPlainObject(v)) return Object.keys(v).length === 0;
  return false;
}

/** Format any parsed JSON / JS value into clean, human-readable text. */
export function formatJsonValue(
  value: unknown,
  opts: { multiline?: boolean; depth?: number; nested?: boolean } = {},
): string {
  const { multiline = false, depth = 0, nested = false } = opts;
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "string") {
    return readableText(value, { multiline: multiline && !nested });
  }
  if (depth >= MAX_DEPTH) return "…";

  if (Array.isArray(value)) {
    const items = value
      .map((item) => formatJsonValue(item, { multiline: false, depth: depth + 1, nested: true }))
      .filter(Boolean);
    if (!items.length) return "";
    if (multiline && !nested && value.some((item) => isPlainObject(item) || Array.isArray(item))) {
      return items.map((item) => `• ${item}`).join("\n");
    }
    return items.join(", ");
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value).filter(([, v]) => !isEmptyValue(v));
    if (!entries.length) return "";

    if (multiline && !nested) {
      const pad = "  ".repeat(depth);
      const lines: string[] = [];
      for (const [k, v] of entries) {
        const label = humanizeKey(k, true);
        if (isPlainObject(v) && depth + 1 < MAX_DEPTH) {
          const child = formatJsonValue(v, { multiline: true, depth: depth + 1, nested: false });
          if (child) lines.push(`${pad}${label}:\n${child}`);
        } else if (Array.isArray(v) && v.some((x) => isPlainObject(x) || Array.isArray(x)) && depth + 1 < MAX_DEPTH) {
          const items = v
            .map((item) => formatJsonValue(item, { multiline: false, depth: depth + 1, nested: true }))
            .filter(Boolean);
          if (items.length) {
            lines.push(`${pad}${label}:\n${items.map((item) => `${pad}  • ${item}`).join("\n")}`);
          }
        } else {
          const formatted = formatJsonValue(v, { multiline: false, depth: depth + 1, nested: true });
          if (formatted) lines.push(`${pad}${label}: ${formatted}`);
        }
      }
      return lines.join("\n");
    }

    const parts: string[] = [];
    for (const [k, v] of entries) {
      const formatted = formatJsonValue(v, { multiline: false, depth: depth + 1, nested: true });
      if (formatted) parts.push(`${humanizeKey(k)}: ${formatted}`);
    }
    if (!parts.length) return "";
    const joined = parts.join(", ");
    return nested && parts.length > 1 ? `(${joined})` : joined;
  }

  return String(value);
}

/** Find the index of the matching closing `}` or `]` for `text[start]`, respecting JSON strings. */
function findMatchingBracket(text: string, start: number): number {
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Extract complete `"key": value` pairs from a truncated JSON object preview (e.g. `{"a":"x","b":2,"c":"cut...`). */
function formatTruncatedJsonObject(snippet: string): string | null {
  if (!snippet.startsWith("{")) return null;
  const pairRe = /"([^"\\]+)"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/g;
  const parts: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = pairRe.exec(snippet)) !== null) {
    const key = m[1]!;
    const rawVal = m[2]!;
    try {
      const parsed = JSON.parse(rawVal);
      if (parsed === null || parsed === "") continue;
      const formatted = formatJsonValue(parsed, { multiline: false, depth: 1, nested: true });
      if (formatted) parts.push(`${humanizeKey(key)}: ${formatted}`);
    } catch {
      // Skip malformed value.
    }
  }
  return parts.length ? `${parts.join(", ")}…` : null;
}

function joinPrefix(prefix: string, formatted: string): string {
  if (!formatted) return prefix.trimEnd();
  const trimmedPrefix = prefix.trimEnd();
  if (!trimmedPrefix) return formatted;
  const last = trimmedPrefix[trimmedPrefix.length - 1]!;
  if (/[:—–\-([,/]/.test(last)) return `${trimmedPrefix} ${formatted}`;
  return `${trimmedPrefix} — ${formatted}`;
}

/** Replace pure, embedded, or truncated JSON objects/arrays in `text` with human-readable text. */
function formatEmbeddedJson(text: string, multiline: boolean): string {
  const trimmed = text.trim();
  if (!trimmed) return "";

  // Fast path: entire string is a JSON object or array.
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed) || Array.isArray(parsed)) {
        return formatJsonValue(parsed, { multiline });
      }
    } catch {
      // Fall through to embedded scanner.
    }
  }

  if (!text.includes("{") && !text.includes("[")) return text;

  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "{" || ch === "[") {
      const end = findMatchingBracket(text, i);
      if (end !== -1) {
        const candidate = text.slice(i, end + 1);
        // Only try JSON.parse on plausible JSON (starts with `{"` or `[]` or `["` or `[{` or `[number/bool`).
        if (/^(\{\s*["}]|\[\s*[\[{"\-\d\]tfn])/.test(candidate)) {
          try {
            const parsed = JSON.parse(candidate);
            if (isPlainObject(parsed) || Array.isArray(parsed)) {
              const formatted = formatJsonValue(parsed, { multiline: false });
              out = joinPrefix(out, formatted);
              i = end + 1;
              continue;
            }
          } catch {
            // Not valid JSON; keep literal character.
          }
        }
      } else if (ch === "{" && /^\{\s*"[^"\\]+"\s*:/.test(text.slice(i))) {
        // Truncated JSON object preview at the end of a string.
        const truncated = formatTruncatedJsonObject(text.slice(i));
        if (truncated) {
          out = joinPrefix(out, truncated);
          break;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** Format a single-line node label or title, turning any JSON or markup into clean text. */
export function readableLabel(text: string | null | undefined): string {
  if (!text) return "";
  const withJson = formatEmbeddedJson(text, false);
  const noHtml = stripHtml(withJson, false);
  const noMd = stripMarkdown(noHtml, false);
  return cleanWhitespace(noMd, false);
}

/** Format prose, descriptions, or plain-text fields, turning any JSON or markup into clean text. */
export function readableText(text: string | null | undefined, opts: { multiline?: boolean } = {}): string {
  if (!text) return "";
  const multiline = opts.multiline ?? false;
  const withJson = formatEmbeddedJson(text, multiline);
  const noHtml = stripHtml(withJson, multiline);
  const noMd = stripMarkdown(noHtml, multiline);
  return cleanWhitespace(noMd, multiline);
}

/** Format any property value (string, object, array, primitive) for read-only display. */
export function readableValue(value: unknown, opts: { multiline?: boolean } = {}): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return readableText(value, opts);
  return formatJsonValue(value, opts);
}

const HTML_BLOCK_START = /^<(?:!doctype\s+html|html|head|body|div|p|section|article|main|header|footer|table|ul|ol|dl|h[1-6]|blockquote|figure)\b/i;

/** Detect whether a body/docs string is raw JSON, raw HTML, or Markdown. */
export function detectBodyKind(text: string): "json" | "html" | "markdown" {
  const trimmed = text.trim();
  if (!trimmed) return "markdown";
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed) || Array.isArray(parsed)) return "json";
    } catch {
      // Not valid JSON.
    }
  }
  if (HTML_BLOCK_START.test(trimmed) && /<\/[a-zA-Z][a-zA-Z0-9:-]*>/.test(trimmed)) {
    return "html";
  }
  return "markdown";
}
