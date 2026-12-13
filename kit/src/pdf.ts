// `@strut/kit/pdf`: a PDF's pages as pictures, drawn in the page one at a
// time, so a document scanned elsewhere (a library's book scanner) arrives
// page by page, like photos. pdf.js does the drawing, and only an app that
// imports this carries it (about 2 MB of its document); it is evaluated on
// the first `openPdf`.
//
// Two things an app's frame refuses, and what is done instead:
// - A Worker. The document's CSP has no worker-src, and a script from a URL
//   never runs. pdf.js takes its worker's code from `globalThis.pdfjsWorker`
//   and parses on the page's own thread, a page at a time.
// - A fetch from the network. pdf.js's WebAssembly decoders (JBIG2 and fax,
//   which black-and-white scans use, and JPEG 2000) are fetched from a URL.
//   Here they are imported, so the app build puts them in the document as
//   data URLs, and `InDocument` hands pdf.js their bytes. Its ICC colour
//   module and its standard fonts are left out: it then uses the colours and
//   fonts it has, which a scan's pictures do not need.
//
// The `legacy` build: the modern one calls `Map.prototype.getOrInsertComputed`
// and `Math.sumPrecise` with no fallback, which an iPhone may not have.

/** How a page is drawn. */
export interface PdfPageOptions {
  /** The picture's long side, at most, in pixels (default 1600). */
  maxSide?: number;
  /** JPEG quality, 0 to 1 (default 0.85). */
  quality?: number;
}

/** An open PDF (`openPdf`). */
export interface PdfPages {
  /** How many pages it has. */
  readonly count: number;
  /** Page `n` (1 is the first) as a JPEG `File` named after the PDF
   *  (`thesis-p007.jpg`). Pages are drawn one at a time, in the order asked. */
  page(n: number, opts?: PdfPageOptions): Promise<File>;
  /** Let it go, and the memory it holds. */
  close(): Promise<void>;
}

/** Whether a picked file is a PDF (by its type, or its name where the type is missing). */
export const isPdf = (file: Blob & { name?: string }): boolean => file.type === "application/pdf" || /\.pdf$/i.test(file.name ?? "");

/** The canvas a page may need at most: iOS draws nothing on a larger one. */
export const MAX_PIXELS = 16_000_000;

/** The scale that fits a page of `width` × `height` points within `maxSide`
 *  pixels on its long side and `MAX_PIXELS` in all. */
export function pageScale(width: number, height: number, maxSide = 1600): number {
  const byside = maxSide / Math.max(width, height);
  return Math.min(byside, Math.sqrt(MAX_PIXELS / (width * height)));
}

/** A page's picture's name: the PDF's, without `.pdf`, and the page number
 *  padded to sort (`thesis-p007.jpg`; `page-p007.jpg` for a PDF with no name). */
export function pageName(pdfName: string | undefined, n: number, count: number): string {
  const stem = (pdfName ?? "").replace(/\.pdf$/i, "").trim() || "page";
  return `${stem}-p${String(n).padStart(Math.max(3, String(count).length), "0")}.jpg`;
}

/** The decoders pdf.js asks for by file name, in the document. */
const WASM: Record<string, () => Promise<{ default: string }>> = {
  "jbig2.wasm": () => import("pdfjs-dist/wasm/jbig2.wasm"),
  "openjpeg.wasm": () => import("pdfjs-dist/wasm/openjpeg.wasm"),
};

/** pdf.js's `BinaryDataFactory`: the bytes it would fetch, from the document. */
class InDocument {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const load = kind === "wasmUrl" ? WASM[filename] : undefined;
    if (!load) throw new Error(`${filename} is not in the app`);
    const res = await fetch((await load()).default);
    return new Uint8Array(await res.arrayBuffer());
  }
}

/**
 * Open a PDF the person picked. Throws pdf.js's error for one it cannot
 * open: `name` is `"PasswordException"` for a locked PDF (open it again with
 * its `password`), `"InvalidPDFException"` for a file that is not one.
 */
export async function openPdf(file: Blob & { name?: string }, opts: { password?: string } = {}): Promise<PdfPages> {
  const [pdfjs, worker] = await Promise.all([import("pdfjs-dist/legacy/build/pdf.mjs"), import("pdfjs-dist/legacy/build/pdf.worker.mjs")]);
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = { WorkerMessageHandler: worker.WorkerMessageHandler };
  const task = pdfjs.getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    ...(opts.password !== undefined ? { password: opts.password } : {}),
    BinaryDataFactory: InDocument,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
  const doc = await task.promise;
  const count = doc.numPages;
  let queue: Promise<unknown> = Promise.resolve();
  return {
    count,
    page(n, o = {}) {
      if (!Number.isInteger(n) || n < 1 || n > count) return Promise.reject(new RangeError(`page ${n}: the PDF has ${count}`));
      const drawn = queue.then(() => draw(doc, n, pageName(file.name, n, count), o));
      queue = drawn.catch(() => undefined);
      return drawn;
    },
    close: () => task.destroy(),
  };
}

type Doc = Awaited<ReturnType<typeof import("pdfjs-dist/legacy/build/pdf.mjs").getDocument>["promise"]>;

async function draw(doc: Doc, n: number, name: string, { maxSide = 1600, quality = 0.85 }: PdfPageOptions): Promise<File> {
  const page = await doc.getPage(n);
  const canvas = document.createElement("canvas");
  try {
    const size = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: pageScale(size.width, size.height, maxSide) });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    await page.render({ canvas, viewport }).promise;
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!blob) throw new Error(`page ${n} could not be drawn`);
    return new File([blob], name, { type: "image/jpeg" });
  } finally {
    // iOS keeps a canvas's memory until its size is 0.
    canvas.width = canvas.height = 0;
    page.cleanup();
  }
}
