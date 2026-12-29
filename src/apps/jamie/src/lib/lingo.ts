// Pure helpers for highlighting flagged unknown terms inline in a user's Jamie
// message and building `lingo/save` payloads. Kept free of React/DOM imports so
// it can be unit-tested directly under Node.
import type { UnknownTerm } from "./types";

export type PromptSegment =
  | { kind: "text"; text: string }
  | { kind: "term"; text: string; term: UnknownTerm };

export interface LingoSavePayload {
  name: string;
  description?: string;
  source: "jamie-chat";
  conversationId?: string;
  runId?: string;
  quote?: string;
}

const URL_RE = /(?:https?|ftp|file):\/\/\S+|mailto:\S+|www\.\S+/gi;
const SLASH_PATH_RE = /\S*\/\S*/g;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

export function unknownTermKey(word: string): string {
  return word.trim().toLowerCase();
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Byte/code-unit ranges in `text` that must never be highlighted: fenced code
 *  blocks, inline code spans, URLs, and slash-separated paths. */
export function excludedPromptSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    // 1. Fenced code block at start of line: optional spaces/tabs, then 3+ ` or ~.
    if (i === 0 || text[i - 1] === "\n") {
      let j = i;
      while (j < n && (text[j] === " " || text[j] === "\t")) j++;
      const ch = text[j];
      if (ch === "`" || ch === "~") {
        let k = j;
        while (k < n && text[k] === ch) k++;
        const len = k - j;
        if (len >= 3) {
          const lineEnd = text.indexOf("\n", k);
          if (lineEnd === -1) {
            const closeIdx = text.indexOf(ch.repeat(len), k);
            if (closeIdx >= 0) {
              spans.push([j, closeIdx + len]);
              i = closeIdx + len;
              continue;
            }
            spans.push([j, n]);
            break;
          }
          let pos = lineEnd + 1;
          let closed = -1;
          while (pos < n) {
            let p = pos;
            while (p < n && (text[p] === " " || text[p] === "\t")) p++;
            let c = p;
            while (c < n && text[c] === ch) c++;
            if (c - p >= len) {
              let tail = c;
              while (tail < n && (text[tail] === " " || text[tail] === "\t" || text[tail] === "\r")) tail++;
              if (tail === n || text[tail] === "\n") {
                closed = tail;
                break;
              }
            }
            const nextNl = text.indexOf("\n", pos);
            if (nextNl === -1) break;
            pos = nextNl + 1;
          }
          const end = closed >= 0 ? closed : n;
          spans.push([j, end]);
          i = end;
          continue;
        }
      }
    }
    // 2. Inline code span: 1+ backticks matched by the exact same count.
    if (text[i] === "`") {
      let k = i;
      while (k < n && text[k] === "`") k++;
      const ticks = k - i;
      let p = k;
      let found = -1;
      while (p < n) {
        if (text[p] === "`") {
          let e = p;
          while (e < n && text[e] === "`") e++;
          if (e - p === ticks) {
            found = e;
            break;
          }
          p = e;
        } else {
          p++;
        }
      }
      if (found >= 0) {
        spans.push([i, found]);
        i = found;
        continue;
      }
      i = k;
      continue;
    }
    i++;
  }
  // 3. URLs.
  for (const m of text.matchAll(URL_RE)) {
    spans.push([m.index!, m.index! + m[0].length]);
  }
  // 4. Slash-separated paths (e.g. src/apps/jamie, /etc/hosts).
  for (const m of text.matchAll(SLASH_PATH_RE)) {
    spans.push([m.index!, m.index! + m[0].length]);
  }
  return spans;
}

function overlaps(start: number, end: number, ranges: ReadonlyArray<[number, number]>): boolean {
  for (const [s, e] of ranges) {
    if (start < e && end > s) return true;
  }
  return false;
}

function isWholeWordBoundary(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1]! : "";
  const after = end < text.length ? text[end]! : "";
  const first = text[start] ?? "";
  const last = text[end - 1] ?? "";
  if (WORD_CHAR_RE.test(first) && before && WORD_CHAR_RE.test(before)) return false;
  if (WORD_CHAR_RE.test(last) && after && WORD_CHAR_RE.test(after)) return false;
  return true;
}

/** Splits `prompt` into plain text and matched unknown-term segments.
 *  Matches whole-word, case-insensitively, skipping code blocks, inline code,
 *  URLs, slash-separated paths, and any term already in `resolvedKeys`. */
export function segmentPromptWithUnknownTerms(
  prompt: string,
  terms: readonly UnknownTerm[] | undefined,
  resolvedKeys?: ReadonlySet<string>,
): PromptSegment[] {
  if (!prompt) return [];
  if (!terms?.length) return [{ kind: "text", text: prompt }];

  const active: UnknownTerm[] = [];
  const seen = new Set<string>();
  for (const t of terms) {
    const word = t.word.trim();
    if (!word || word.includes("`") || word.includes("/")) continue;
    const key = unknownTermKey(word);
    if (seen.has(key) || resolvedKeys?.has(key)) continue;
    seen.add(key);
    active.push(t.suggestion?.trim() ? { word, suggestion: t.suggestion.trim() } : { word });
  }
  if (!active.length) return [{ kind: "text", text: prompt }];

  // Match longer phrases before shorter substrings.
  active.sort((a, b) => b.word.length - a.word.length);

  const excluded = excludedPromptSpans(prompt);
  const picked: Array<{ start: number; end: number; term: UnknownTerm }> = [];
  const pickedRanges: Array<[number, number]> = [];

  for (const term of active) {
    const pattern = term.word
      .split(/\s+/)
      .map(escapeRegex)
      .join("\\s+");
    const re = new RegExp(pattern, "giu");
    for (const m of prompt.matchAll(re)) {
      const start = m.index!;
      const end = start + m[0].length;
      if (start === end) continue;
      if (!isWholeWordBoundary(prompt, start, end)) continue;
      if (overlaps(start, end, excluded) || overlaps(start, end, pickedRanges)) continue;
      picked.push({ start, end, term });
      pickedRanges.push([start, end]);
    }
  }

  if (!picked.length) return [{ kind: "text", text: prompt }];
  picked.sort((a, b) => a.start - b.start);

  const segments: PromptSegment[] = [];
  let cursor = 0;
  for (const hit of picked) {
    if (hit.start > cursor) {
      segments.push({ kind: "text", text: prompt.slice(cursor, hit.start) });
    }
    segments.push({ kind: "term", text: prompt.slice(hit.start, hit.end), term: hit.term });
    cursor = hit.end;
  }
  if (cursor < prompt.length) {
    segments.push({ kind: "text", text: prompt.slice(cursor) });
  }
  return segments;
}

/** Builds the `lingo/save` step input payload from the inline popover form. */
export function buildLingoSavePayload(args: {
  name: string;
  description?: string;
  conversationId?: string | null;
  runId?: string;
  quote?: string;
}): LingoSavePayload {
  const name = args.name.trim();
  const description = args.description?.trim();
  const conversationId = args.conversationId?.trim();
  const runId = args.runId?.trim();
  const quote = args.quote?.trim();
  return {
    name,
    ...(description ? { description } : {}),
    source: "jamie-chat",
    ...(conversationId ? { conversationId } : {}),
    ...(runId ? { runId } : {}),
    ...(quote ? { quote } : {}),
  };
}
