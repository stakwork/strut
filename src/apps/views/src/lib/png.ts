// What a PNG says about itself in a text chunk before its image data: the
// browser that took a strut screenshot is its `Source` (src/browser/shot.ts,
// `withSource`), which ZoomImage shows beside the size.

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** Latin-1, as a `tEXt` chunk and every keyword are: each byte is its own code point. */
const latin1 = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join("");

/** An `iTXt` chunk's text, when it is uncompressed: keyword NUL, flag, method, language NUL, translated keyword NUL, UTF-8. */
function itxtText(after: Uint8Array): string | undefined {
  if (after.length < 2 || after[0] !== 0) return undefined;
  const lang = after.indexOf(0, 2);
  const translated = lang < 0 ? -1 : after.indexOf(0, lang + 1);
  return translated < 0 ? undefined : new TextDecoder().decode(after.subarray(translated + 1));
}

/** The text under `keyword` in a `tEXt` or `iTXt` chunk ahead of the image data; undefined when there is none or the bytes are not a PNG. */
export function pngText(bytes: Uint8Array, keyword: string): string | undefined {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 8; at + 8 <= bytes.length; ) {
    const start = at + 8;
    const end = start + view.getUint32(at);
    const type = latin1(bytes.subarray(at + 4, start));
    if (type === "IDAT" || type === "IEND" || end > bytes.length) return undefined;
    if (type === "tEXt" || type === "iTXt") {
      const data = bytes.subarray(start, end);
      const nul = data.indexOf(0);
      if (nul > 0 && latin1(data.subarray(0, nul)) === keyword) {
        const text = type === "tEXt" ? latin1(data.subarray(nul + 1)) : itxtText(data.subarray(nul + 1));
        if (text) return text;
      }
    }
    at = end + 4;
  }
  return undefined;
}

/** The base64 a file is read as: only its head, where the text chunks are, is decoded. */
const HEAD = 64 * 1024;

/** The browser that took a screenshot, from its PNG's `Source` (base64, as `run/files` reads it). */
export function pngSource(base64: string): string | undefined {
  try {
    return pngText(Uint8Array.from(atob(base64.slice(0, HEAD)), (c) => c.charCodeAt(0)), "Source");
  } catch {
    return undefined;
  }
}

/** An image's size from the head of its base64: a PNG's IHDR, or an SVG's
 *  `width` and `height` (else its `viewBox`). Undefined for anything else. */
export function imageSize(base64: string): { width: number; height: number } | undefined {
  let head: Uint8Array;
  try {
    head = Uint8Array.from(atob(base64.slice(0, 4096)), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
  if (head.length >= 24 && SIGNATURE.every((b, i) => head[i] === b) && latin1(head.subarray(12, 16)) === "IHDR") {
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    return width && height ? { width, height } : undefined;
  }
  const svg = /<svg\b[^>]*>/i.exec(new TextDecoder().decode(head))?.[0];
  if (!svg) return undefined;
  const attr = (name: string) => Number(new RegExp(`\\s${name}="\\s*([\\d.]+)(?:px)?\\s*"`).exec(svg)?.[1]);
  const [width, height] = [attr("width"), attr("height")];
  if (width > 0 && height > 0) return { width, height };
  const box = /\sviewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"/.exec(svg);
  return box && Number(box[1]) > 0 && Number(box[2]) > 0 ? { width: Number(box[1]), height: Number(box[2]) } : undefined;
}
