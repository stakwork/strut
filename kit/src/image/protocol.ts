// ── The host's pictures ─────────────────────────────────────────────────────
// An app's frame is a sandboxed document with an opaque origin, and a browser
// sends no `Referer` from such a document, whatever referrer policy the page
// or the element names. A server that tells sites apart by `Referer` then
// refuses the picture: OpenStreetMap's tiles answer every request with an
// "Access blocked" image (its tile usage policy asks for a valid Referer).
// The refusal is itself a picture, so the page cannot even see it failed.
//
// So the HOST loads it, as it takes the camera's photo and reads the
// location: the page asks for a picture by URL, and the host's own page (a
// real origin, whose requests carry its `Referer`) fetches it and hands the
// bytes over. Only from the hosts the app's version declares
// (`csp.resourceDomains` in app.yaml): the same ones its `<img>` may load.

/** What a host puts in `ui/initialize`'s `hostCapabilities.experimental`
 *  when it loads pictures for this page: `{ v: 1, hosts }`, `hosts` the
 *  app's declared `csp.resourceDomains` (the only ones it loads from). */
export const IMAGE_CAPABILITY = "strut/image";
/** Page → host: load this picture. `{ url }` → `ImageAnswer`. */
export const IMAGE_LOAD_METHOD = "strut/image/load";
/** How long a page waits for the host's answer. */
export const IMAGE_LOAD_TIMEOUT_MS = 30_000;
/** How long the host gives the picture's server. */
export const IMAGE_FETCH_TIMEOUT_MS = 20_000;
/** The biggest picture the host hands over. */
export const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
/** The longest URL a page may name. */
export const IMAGE_URL_MAX = 2048;

/** Why there is no picture: `refused`, the host will not load this URL (not
 *  https, not a declared host, not a picture, too big); `failed`, it tried
 *  and the server did not give one (unreachable, an error status, or a
 *  server that lets no other site read its pictures). */
export type ImageRefusal = "refused" | "failed";

/** The picture, base64, with its media type; or why not. Never a rejection. */
export type ImageAnswer = { ok: true; mediaType: string; data: string } | { ok: false; why: ImageRefusal };

/** The hosts the host loads pictures from for this page, or null when it
 *  loads none. */
export function imageCapabilityOf(hostCapabilities: unknown): { hosts: string[] } | null {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[IMAGE_CAPABILITY];
  if (typeof c !== "object" || c === null || (c as { v?: unknown }).v !== 1) return null;
  const hosts = (c as { hosts?: unknown }).hosts;
  return { hosts: Array.isArray(hosts) ? hosts.filter((h): h is string => typeof h === "string") : [] };
}

/** One declared host as `csp.resourceDomains` writes it: `https://` then a
 *  host (`*.` first for any subdomain), an optional port (`*` for any) and
 *  an optional path. */
const DOMAIN = /^https:\/\/((?:\*\.)?[a-z0-9.-]+)(?::(\d+|\*))?(\/[^?#]*)?$/i;

function within(u: URL, domain: string): boolean {
  const m = DOMAIN.exec(domain.trim());
  if (!m) return false;
  const host = m[1]!.toLowerCase();
  const name = u.hostname.toLowerCase();
  // `*.example.com` is any subdomain, never `example.com` itself (CSP's rule).
  if (host.startsWith("*.") ? !(name.length > host.length - 1 && name.endsWith(host.slice(1))) : name !== host) return false;
  if (m[2] !== "*" && (u.port || "443") !== (m[2] ?? "443")) return false;
  const path = m[3];
  if (!path || path === "/") return true;
  return path.endsWith("/") ? u.pathname.startsWith(path) : u.pathname === path;
}

/** Whether `url` is one a page may ask for: https, no user or password, and
 *  under one of the declared `hosts`. Both sides ask: the page to know
 *  whether to go through the host, the host before it fetches anything. */
export function imageUrlAllowed(url: string, hosts: readonly string[]): boolean {
  if (typeof url !== "string" || !url || url.length > IMAGE_URL_MAX) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  return hosts.some((h) => within(u, h));
}

/** A page's load params, checked: `{ url }` and nothing else. */
export function parseLoadParams(params: unknown): { ok: true; url: string } | { ok: false; error: string } {
  const p = (params ?? {}) as Record<string, unknown>;
  if (typeof p !== "object" || Array.isArray(p)) return { ok: false, error: "load: params must be an object { url }" };
  for (const k of Object.keys(p)) if (k !== "url") return { ok: false, error: `load: unknown field "${k}" (only url)` };
  if (typeof p["url"] !== "string" || !p["url"] || p["url"].length > IMAGE_URL_MAX) return { ok: false, error: `load: url is an https address, at most ${IMAGE_URL_MAX} characters` };
  return { ok: true, url: p["url"] };
}

/** Whether a media type is a picture's (`image/png`, with or without parameters). */
export function isImageType(mediaType: unknown): mediaType is string {
  return typeof mediaType === "string" && /^image\/[a-z0-9.+-]+(\s*;.*)?$/i.test(mediaType.trim());
}

/** A host's answer, checked: anything that is not a picture is `failed`. */
export function imageAnswerOf(raw: unknown): ImageAnswer {
  const r = (raw ?? {}) as Record<string, unknown>;
  if (r["ok"] === true && isImageType(r["mediaType"]) && typeof r["data"] === "string" && r["data"]) return { ok: true, mediaType: r["mediaType"], data: r["data"] };
  return { ok: false, why: r["ok"] === false && r["why"] === "refused" ? "refused" : "failed" };
}

/** The bridge's own schema stand-in: params pass through, checked by each side. */
export const IMAGE_PASS_THROUGH = {
  "~standard": { version: 1 as const, vendor: "strut", validate: (value: unknown) => ({ value }) },
};
