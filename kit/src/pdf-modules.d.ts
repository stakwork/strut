// What pdf.ts imports that ships no types.

/** A WebAssembly file, which the app build makes a data URL. */
declare module "pdfjs-dist/wasm/*.wasm" {
  const url: string;
  export default url;
}

/** pdf.js's worker code, run on the page's own thread (pdf.ts). */
declare module "pdfjs-dist/legacy/build/pdf.worker.mjs" {
  export const WorkerMessageHandler: unknown;
}
