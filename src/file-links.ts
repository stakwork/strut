/**
 * File links (docs/public.md "File links"): how a person's page shows one
 * run file — a worker's own page photo — by `<img src>`, so the phone keeps
 * it and nothing is sent twice. A step hands a link out through
 * `ctx.services.fileLinks` after its own check (whose file it is); the link
 * is signed (auth.ts `fileLink`) and `GET /public/files/…` serves it
 * (src/public-routes.ts), its own budget apart from the visitor's.
 *
 * A picture's link has a SMALL copy (`?size=small`): at most `SMALL_PX` on
 * its longest side, made here by `sharp`, imported on first use.
 */
import { fileLink } from "./auth.js";

/** The longest side of a picture's small copy, in pixels. */
export const SMALL_PX = 360;
/** Small copies made at once: each holds a whole photo while it shrinks. */
const SMALL_AT_ONCE = 4;

const PICTURE = /\.(jpe?g|png|webp|gif|avif|tiff?)$/i;

/** `ctx.services.fileLinks`. */
export interface FileLinksCapability {
  /**
   * A link to one file of a run, for a person's page to show it by: it opens
   * that file alone, with no key, for 48 to 96 hours, and is the same link
   * when asked again within 48 hours. Relative to the server
   * (`/public/files/…`): the kit's `fileLinkUrl` makes it whole. `small`, a
   * picture's, opens a copy at most 360 px on its longest side. `version`:
   * anything that changes when the file does (its hash), so a phone that
   * kept the old one loads it again.
   */
  link(runId: string, path: string, opts?: { version?: string }): { url: string; small?: string };
}

export function fileLinks(): FileLinksCapability {
  return {
    link(runId, path, opts = {}) {
      const v = opts.version ? `&v=${encodeURIComponent(opts.version)}` : "";
      const url = fileLink(runId, path) + v;
      return { url, ...(PICTURE.test(path) ? { small: `${url}&size=small` } : {}) };
    },
  };
}

let running = 0;
const waiting: Array<() => void> = [];

/** A picture's small copy as JPEG, turned as the photo was taken; or null
 *  when `bytes` is not a picture this can read (the file is served as it is). */
export async function smallPicture(bytes: Uint8Array): Promise<Buffer | null> {
  // A slot is handed straight to the next waiting, so never more than SMALL_AT_ONCE.
  if (running < SMALL_AT_ONCE) running++;
  else await new Promise<void>((go) => waiting.push(go));
  try {
    const { default: sharp } = await import("sharp");
    return await sharp(bytes, { failOn: "error" })
      .rotate()
      .flatten({ background: "#ffffff" })
      .resize({ width: SMALL_PX, height: SMALL_PX, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 70 })
      .toBuffer();
  } catch {
    return null;
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}
