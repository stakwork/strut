/**
 * Server-side web link preview: honest hostname, shortened page title,
 * description, favicon data URL, and whether the target's headers allow
 * embedding in a browser iframe.
 *
 * Every outbound request is SSRF-guarded via `validateFetchUrl` (http(s)
 * only, never loopback / private / link-local / metadata addresses), follows
 * at most 5 redirects, aborts on a tight timeout, and caps the bytes read so
 * a large file never buffers in memory. Results are cached in memory with a
 * short TTL so chat threads and sidebar opens stay fast.
 */

import { withoutCredentials, type HostLookup } from "./guarded-http.js";

export interface LinkPreview {
  url: string;
  host: string;
  title: string | null;
  description: string | null;
  favicon: string | null;
  frameable: boolean;
}

export interface ParsedLinkMetadata {
  host: string;
  title: string | null;
  description: string | null;
  faviconUrl: string | null;
}

const MAX_HTML_BYTES = 128 * 1024;
const MAX_FAVICON_BYTES = 32 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const FAVICON_TIMEOUT_MS = 3_500;
const CACHE_TTL_MS = 30 * 60 * 1000;
const CACHE_MAX = 256;
const USER_AGENT = "Mozilla/5.0 (compatible; StrutLinkPreview/1.0)";

const ALLOWED_FAVICON_TYPES = new Set([
  "image/png",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "image/avif",
]);

interface CacheEntry {
  at: number;
  value: LinkPreview;
}

const previewCache = new Map<string, CacheEntry>();

export function clearLinkPreviewCache(): void {
  previewCache.clear();
}

/** Honest host name for `url`, never disguised. */
export function displayHost(raw: string | URL): string {
  try {
    const u = typeof raw === "string" ? new URL(raw) : raw;
    return u.hostname || u.href;
  } catch {
    return typeof raw === "string" ? raw : raw.href;
  }
}

/** Collapses whitespace and truncates `text` to `limit` characters with an
 *  ellipsis when longer. */
export function shortenedTitle(text: string, limit = 48): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= limit || limit <= 1) return collapsed;
  return `${collapsed.slice(0, limit - 1).trimEnd()}…`;
}

/** Decodes common named and numeric HTML entities. */
export function decodeHtmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  const numeric = text.replace(/&#(?:x([0-9a-fA-F]+)|([0-9]+));/g, (full, hex?: string, dec?: string) => {
    const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return full;
    try {
      return String.fromCodePoint(code);
    } catch {
      return full;
    }
  });
  const named: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#39;": "'",
    "&apos;": "'",
    "&nbsp;": " ",
    "&mdash;": "—",
    "&ndash;": "–",
    "&middot;": "·",
    "&bull;": "•",
    "&hellip;": "…",
    "&rsquo;": "’",
    "&lsquo;": "‘",
    "&rdquo;": "”",
    "&ldquo;": "“",
  };
  return numeric.replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp|mdash|ndash|middot|bull|hellip|rsquo|lsquo|rdquo|ldquo);/g, (m) => named[m] ?? m);
}

function attributeValue(name: string, tag: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const m = re.exec(tag);
  if (!m) return null;
  const val = m[1] ?? m[2] ?? m[3] ?? "";
  return val;
}

function extractTitleTag(html: string): string | null {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const raw = m?.[1]?.trim();
  return raw || null;
}

function extractMetaContent(html: string, key: string): string | null {
  const re = /<meta\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const prop = attributeValue("property", tag)?.toLowerCase();
    const name = attributeValue("name", tag)?.toLowerCase();
    if (prop === key || name === key) {
      const content = attributeValue("content", tag)?.trim();
      if (content) return content;
    }
  }
  return null;
}

function extractFaviconHref(html: string): string | null {
  const re = /<link\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  let fallbackApple: string | null = null;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const rel = attributeValue("rel", tag)?.toLowerCase();
    const href = attributeValue("href", tag)?.trim();
    if (!rel || !href || href.toLowerCase().startsWith("data:")) continue;
    const tokens = rel.split(/\s+/);
    if (tokens.includes("icon")) return decodeHtmlEntities(href);
    if (!fallbackApple && (tokens.includes("apple-touch-icon") || tokens.includes("apple-touch-icon-precomposed"))) {
      fallbackApple = decodeHtmlEntities(href);
    }
  }
  return fallbackApple;
}

function cleanText(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
  return cleaned || null;
}

function httpUrl(raw: string, base: URL): string | null {
  try {
    const u = new URL(raw, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** Extracts title, description, and favicon URL from an HTML document prefix.
 *  Falls back to `/favicon.ico` when no `<link rel="icon">` is declared. */
export function parseHtmlLinkMetadata(html: string, baseUrl: URL): ParsedLinkMetadata {
  const host = displayHost(baseUrl);
  const title = cleanText(
    extractMetaContent(html, "og:title") ??
      extractMetaContent(html, "twitter:title") ??
      extractTitleTag(html),
  );
  const description = cleanText(
    extractMetaContent(html, "og:description") ??
      extractMetaContent(html, "twitter:description") ??
      extractMetaContent(html, "description"),
  );
  const declaredHref = extractFaviconHref(html);
  const declaredFavicon = declaredHref ? httpUrl(declaredHref, baseUrl) : null;
  const defaultFavicon = `${baseUrl.origin}/favicon.ico`;
  return { host, title, description, faviconUrl: declaredFavicon ?? defaultFavicon };
}

function headerValue(headers: Headers | Record<string, string>, name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return null;
}

function originMatchesSource(source: string, pageOrigin: string | undefined): boolean {
  const s = source.trim().toLowerCase();
  if (!s) return false;
  if (s === "*") return true;
  if (!pageOrigin) return false;
  let origin: URL;
  try {
    origin = new URL(pageOrigin);
  } catch {
    return false;
  }
  if (s === `${origin.protocol}` || s === `${origin.protocol}//`) return true;
  if (s === origin.origin.toLowerCase()) return true;
  // Wildcard subdomain source such as `https://*.example.com` or `*.example.com`
  const m = /^(?:(https?):\/\/)?\*\.([a-z0-9.-]+)(?::(\d+))?$/i.exec(s);
  if (m) {
    const [, scheme, suffix, port] = m;
    if (scheme && `${scheme}:` !== origin.protocol) return false;
    if (port && origin.port !== port) return false;
    const h = origin.hostname.toLowerCase();
    return h === suffix || h.endsWith(`.${suffix}`);
  }
  return false;
}

/** Whether response headers allow embedding the page in a cross-origin iframe
 *  hosted at `pageOrigin`. */
export function isFrameableHeaders(headers: Headers | Record<string, string>, pageOrigin?: string): boolean {
  const csp = headerValue(headers, "content-security-policy");
  if (csp) {
    const directives = csp.split(";").map((d) => d.trim());
    for (const dir of directives) {
      const lower = dir.toLowerCase();
      if (lower === "frame-ancestors" || lower.startsWith("frame-ancestors ") || lower.startsWith("frame-ancestors\t")) {
        const sources = dir
          .slice("frame-ancestors".length)
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        if (sources.length === 0) return false;
        const allowed = sources.some((src) => {
          const low = src.toLowerCase();
          if (low === "'none'" || low === "'self'") return false;
          return originMatchesSource(src, pageOrigin);
        });
        if (!allowed) return false;
      }
    }
  }
  const xfo = headerValue(headers, "x-frame-options");
  if (xfo) {
    const upper = xfo.trim().toUpperCase();
    if (upper.startsWith("DENY") || upper.startsWith("SAMEORIGIN")) return false;
    if (upper.startsWith("ALLOW-FROM ")) {
      const allowed = upper.slice("ALLOW-FROM ".length).trim();
      if (!originMatchesSource(allowed, pageOrigin)) return false;
    }
  }
  return true;
}

interface GuardedBytesResult {
  finalUrl: URL;
  status: number;
  headers: Headers;
  bytes: Uint8Array;
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function guardedFetchBytes(
  raw: string,
  opts: {
    maxBytes: number;
    timeoutMs: number;
    accept: string;
    fetchImpl: typeof globalThis.fetch;
    lookup?: HostLookup;
  },
): Promise<GuardedBytesResult> {
  const { validateFetchUrl } = await import("./aieo/fetch.js");
  const check = (u: string) => validateFetchUrl(u, opts.lookup ? { lookup: opts.lookup } : {});
  let url = await check(raw);
  let headers: Record<string, string> = {
    Accept: opts.accept,
    "User-Agent": USER_AGENT,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    for (let hop = 0; ; hop++) {
      const res = await opts.fetchImpl(url.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      if (![301, 302, 303, 307, 308].includes(res.status)) {
        const bytes = await readBoundedBytes(res, opts.maxBytes);
        return { finalUrl: url, status: res.status, headers: res.headers, bytes };
      }
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location) throw new Error(`redirect (${res.status}) without Location`);
      if (hop >= 5) throw new Error("too many redirects");
      const next = await check(new URL(location, url).toString());
      if (next.origin !== url.origin) {
        headers = withoutCredentials(headers) ?? {};
      }
      url = next;
    }
  } finally {
    clearTimeout(timer);
  }
}

function normalizeCacheKey(raw: string, pageOrigin?: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    return `${pageOrigin ?? ""}|${u.href}`;
  } catch {
    return `${pageOrigin ?? ""}|${raw}`;
  }
}

function cacheSet(key: string, value: LinkPreview): void {
  if (previewCache.size >= CACHE_MAX) {
    const oldest = previewCache.keys().next().value;
    if (oldest !== undefined) previewCache.delete(oldest);
  }
  previewCache.set(key, { at: Date.now(), value });
}

function faviconMime(contentType: string | null, url: URL): string | null {
  const base = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (ALLOWED_FAVICON_TYPES.has(base)) return base;
  const path = url.pathname.toLowerCase();
  if (path.endsWith(".ico")) return "image/x-icon";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".webp")) return "image/webp";
  return null;
}

/** Fetch SSRF-safe preview metadata for an `http(s)` URL. Never throws on
 *  unreachable/blocked hosts — returns a graceful fallback with `host` and
 *  `frameable: false`. */
export async function fetchLinkPreview(
  rawUrl: string,
  opts: {
    pageOrigin?: string;
    timeoutMs?: number;
    fetch?: typeof globalThis.fetch;
    lookup?: HostLookup;
    skipCache?: boolean;
  } = {},
): Promise<LinkPreview> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http(s) URLs are supported");
  }

  const cacheKey = normalizeCacheKey(parsed.href, opts.pageOrigin);
  if (!opts.skipCache) {
    const hit = previewCache.get(cacheKey);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  }

  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const fallback: LinkPreview = {
    url: parsed.href,
    host: displayHost(parsed),
    title: null,
    description: null,
    favicon: null,
    frameable: false,
  };

  try {
    const page = await guardedFetchBytes(parsed.href, {
      maxBytes: MAX_HTML_BYTES,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      fetchImpl,
      ...(opts.lookup ? { lookup: opts.lookup } : {}),
    });

    const frameable = page.status >= 200 && page.status < 400 && isFrameableHeaders(page.headers, opts.pageOrigin);
    const contentType = (page.headers.get("content-type") ?? "").toLowerCase();
    const isHtml = !contentType || contentType.includes("text/html") || contentType.includes("application/xhtml+xml");

    let title: string | null = null;
    let description: string | null = null;
    let faviconUrl: string | null = `${page.finalUrl.origin}/favicon.ico`;

    if (isHtml && page.bytes.byteLength > 0) {
      const html = new TextDecoder("utf-8", { fatal: false }).decode(page.bytes);
      const meta = parseHtmlLinkMetadata(html, page.finalUrl);
      title = meta.title;
      description = meta.description;
      faviconUrl = meta.faviconUrl;
    }

    let favicon: string | null = null;
    if (faviconUrl) {
      try {
        const iconRes = await guardedFetchBytes(faviconUrl, {
          maxBytes: MAX_FAVICON_BYTES,
          timeoutMs: FAVICON_TIMEOUT_MS,
          accept: "image/*,*/*;q=0.8",
          fetchImpl,
          ...(opts.lookup ? { lookup: opts.lookup } : {}),
        });
        if (iconRes.status >= 200 && iconRes.status < 300 && iconRes.bytes.byteLength > 0) {
          const mime = faviconMime(iconRes.headers.get("content-type"), iconRes.finalUrl);
          if (mime) {
            favicon = `data:${mime};base64,${Buffer.from(iconRes.bytes).toString("base64")}`;
          }
        }
      } catch {
        // Favicon is optional; keep clean globe fallback.
      }
    }

    const result: LinkPreview = {
      url: page.finalUrl.href,
      host: displayHost(page.finalUrl),
      title,
      description,
      favicon,
      frameable,
    };
    if (!opts.skipCache) cacheSet(cacheKey, result);
    return result;
  } catch {
    if (!opts.skipCache) cacheSet(cacheKey, fallback);
    return fallback;
  }
}
