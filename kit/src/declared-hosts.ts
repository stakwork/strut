// ── The hosts an app's version declares ────────────────────────────────────
// `csp.resourceDomains` in app.yaml are the only hosts an app's document may
// load from, so the only hosts it can send anything to. Whatever the HOST
// reaches on a page's behalf stays within them too: the pictures it loads
// (./image). A `live-video` app's page may also connect to them, to join a
// room (../live-video-hooks.ts). Both sides ask: the page before it asks the
// host or connects, the host before it reaches out.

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

/** Whether `url` is under one of the declared `hosts`: its scheme `scheme`
 *  (`https:` for a picture, `wss:` for a room: an `https://` entry covers
 *  both, as the document's CSP reads it), no user or password, at most
 *  `max` characters. */
export function declaredUrl(url: unknown, hosts: readonly string[], scheme: "https:" | "wss:", max: number): boolean {
  if (typeof url !== "string" || !url || url.length > max) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== scheme || u.username || u.password) return false;
  return hosts.some((h) => within(u, h));
}
