/** The app's side of the host's pictures (./protocol): `covers(url)` when the
 *  host loads that URL for this page; `load` asks it for the picture. Where
 *  the host loads none (an older host, a URL outside the app's declared
 *  hosts) the page uses the URL itself, as it always did. No React. */
import { IMAGE_LOAD_METHOD, IMAGE_LOAD_TIMEOUT_MS, IMAGE_PASS_THROUGH, imageAnswerOf, imageCapabilityOf, imageUrlAllowed, type ImageRefusal } from "./protocol.js";

/** What of the MCP Apps `App` the client uses. */
export interface ImageBridgeApp {
  getHostCapabilities(): unknown;
  request(r: { method: string; params?: Record<string, unknown> }, schema: unknown, options?: { timeout?: number }): Promise<unknown>;
}

/** A picture the host loaded, as a `Blob` of its own type; or why not. */
export type LoadedImage = { ok: true; blob: Blob } | { ok: false; why: ImageRefusal };

export interface ImageClient {
  /** The host loads pictures for this page. */
  available(): boolean;
  /** The host loads THIS url: it is under a host the app declares. */
  covers(url: string): boolean;
  /** The picture at `url`, loaded by the host. Never rejects. */
  load(url: string): Promise<LoadedImage>;
}

function blobOf(data: string, mediaType: string): Blob {
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mediaType });
}

export function createBridgeImages(app: ImageBridgeApp): ImageClient {
  const hosts = () => imageCapabilityOf(app.getHostCapabilities())?.hosts ?? null;
  const covers = (url: string) => {
    const h = hosts();
    return !!h && imageUrlAllowed(url, h);
  };
  return {
    available: () => hosts() !== null,
    covers,
    async load(url) {
      if (!covers(url)) return { ok: false, why: "refused" };
      try {
        const answer = imageAnswerOf(await app.request({ method: IMAGE_LOAD_METHOD, params: { url } }, IMAGE_PASS_THROUGH, { timeout: IMAGE_LOAD_TIMEOUT_MS }));
        return answer.ok ? { ok: true, blob: blobOf(answer.data, answer.mediaType) } : answer;
      } catch {
        return { ok: false, why: "failed" };
      }
    },
  };
}

export const NO_IMAGES: ImageClient = {
  available: () => false,
  covers: () => false,
  load: async () => ({ ok: false, why: "refused" }),
};
