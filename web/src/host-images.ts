// ── Pictures this page loads for an app (kit/src/image/protocol.ts) ────────
// An app's frame has an opaque origin, so its requests carry no `Referer`,
// and a server that asks for one refuses the frame's own `<img>`
// (OpenStreetMap's tiles: an "Access blocked" picture on every tile). This
// page has a real origin: it fetches the picture, with its own `Referer`,
// and hands the bytes to the page (`strut/image/load`, ./app-host).
//
// Only what the app's `<img>` may already load: an https URL under a host its
// version declares (`csp.resourceDomains`, read off its build.json), a GET
// with no cookie, a picture, at most `IMAGE_MAX_BYTES`, and a redirect that
// leaves the declared hosts is refused. What the page gains is the bytes of a
// picture whose server lets other sites read it, where before it could only
// show it. Pure but for `fetch`: tested by ./host-images.test.ts.
import { IMAGE_FETCH_TIMEOUT_MS, IMAGE_MAX_BYTES, imageUrlAllowed, isImageType, type ImageAnswer } from "../../kit/src/image/protocol";

/** How many pictures one page has in flight at once, and how many more may wait. */
export const IMAGE_IN_FLIGHT = 8;
export const IMAGE_WAITING_MAX = 512;

const REFUSED: ImageAnswer = { ok: false, why: "refused" };
const FAILED: ImageAnswer = { ok: false, why: "failed" };

function base64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export interface ImageLoaderDeps {
  /** `fetch`, the page's own by default. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** How long the picture's server is given. */
  timeoutMs?: number;
}

async function fetchImage(url: string, hosts: readonly string[], deps: ImageLoaderDeps): Promise<ImageAnswer> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), deps.timeoutMs ?? IMAGE_FETCH_TIMEOUT_MS);
  try {
    // No cookie ever; the Referer is this page's origin alone, never its
    // path or query (which name the app and what it was opened with).
    const res = await (deps.fetch ?? ((u, init) => fetch(u, init)))(url, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      redirect: "follow",
      referrerPolicy: "strict-origin",
      signal: abort.signal,
    });
    if (!res.ok) return FAILED;
    // A redirect that left the app's declared hosts: its <img> could not follow it either.
    if (res.url && !imageUrlAllowed(res.url, hosts)) return REFUSED;
    const type = res.headers.get("content-type");
    if (!isImageType(type)) return REFUSED;
    if (Number(res.headers.get("content-length") ?? 0) > IMAGE_MAX_BYTES) return REFUSED;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > IMAGE_MAX_BYTES) return REFUSED;
    if (!bytes.length) return FAILED;
    return { ok: true, mediaType: type.split(";")[0]!.trim().toLowerCase(), data: base64(bytes) };
  } catch {
    // Unreachable, timed out, or a server that lets no other site read it.
    return FAILED;
  } finally {
    clearTimeout(timer);
  }
}

/** The loader for ONE app's page: `hosts`, the resource domains its version
 *  declares. A URL outside them is refused before anything is fetched. At
 *  most `IMAGE_IN_FLIGHT` at once; the rest wait their turn, and past
 *  `IMAGE_WAITING_MAX` waiting a new one fails. Never rejects. */
export function createImageLoader(hosts: readonly string[], deps: ImageLoaderDeps = {}): (url: string) => Promise<ImageAnswer> {
  let inFlight = 0;
  const waiting: Array<() => void> = [];
  const turn = (): Promise<boolean> => {
    if (inFlight < IMAGE_IN_FLIGHT) {
      inFlight++;
      return Promise.resolve(true);
    }
    if (waiting.length >= IMAGE_WAITING_MAX) return Promise.resolve(false);
    return new Promise((resolve) => waiting.push(() => resolve(true)));
  };
  const done = () => {
    const next = waiting.shift();
    // The slot passes straight to the next in line.
    if (next) next();
    else inFlight--;
  };
  return async (url) => {
    if (!imageUrlAllowed(url, hosts)) return REFUSED;
    if (!(await turn())) return FAILED;
    try {
      return await fetchImage(url, hosts, deps);
    } finally {
      done();
    }
  };
}
