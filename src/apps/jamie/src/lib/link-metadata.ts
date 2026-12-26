// Pure URL metadata helpers for LinkObjectBlock (mirroring Peel's LinkMetadata).

/** Parse `href` as an `http:` or `https:` URL; null for mailto, relative, or
 *  custom-scheme links. */
export function webUrlOf(href: string | undefined): URL | null {
  if (!href) return null;
  try {
    const u = new URL(href);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

/** Honest host name for `url`. */
export function displayHost(url: URL): string {
  return url.hostname || url.href;
}

/** Shortened path (and query, if present) used as a fallback label before a
 *  page title arrives or when a site has none. Null for a bare root `/`. */
export function fallbackPath(url: URL, limit = 36): string | null {
  let combined = url.pathname || "";
  if (url.search) combined += url.search;
  const trimmed = combined.trim();
  if (!trimmed || trimmed === "/") return null;
  const cleaned = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
  if (!cleaned) return null;
  let decoded = cleaned;
  try {
    decoded = decodeURIComponent(cleaned);
  } catch {
    // Keep raw percent-encoded path if malformed.
  }
  return shortenedTitle(decoded, limit);
}

/** Collapses whitespace and truncates `text` to `limit` characters with an
 *  ellipsis when longer. */
export function shortenedTitle(text: string, limit = 44): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= limit || limit <= 1) return collapsed;
  return `${collapsed.slice(0, limit - 1).trimEnd()}…`;
}

/** True when a markdown link's visible text is just the URL itself (e.g. a
 *  remark-gfm autolink), so we should show the fetched title or fallback path
 *  instead of repeating the raw URL. */
export function isRawUrlLabel(label: string, href: string): boolean {
  const a = label.trim().replace(/\/+$/, "");
  const b = href.trim().replace(/\/+$/, "");
  if (!a) return true;
  if (a === b) return true;
  // Also treat decoded URL or scheme-stripped URL as raw.
  try {
    if (decodeURIComponent(a) === decodeURIComponent(b)) return true;
  } catch {
    // Ignore malformed percent-encoding.
  }
  const stripScheme = (s: string) => s.replace(/^https?:\/\//i, "");
  return stripScheme(a) === stripScheme(b);
}

/** Host deep link that opens a web URL in the side panel beside the app. */
export function sidebarLinkHref(url: string): string {
  return `?url=${encodeURIComponent(url)}`;
}
