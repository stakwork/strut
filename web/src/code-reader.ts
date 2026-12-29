// ── Reading barcodes and QR codes off the camera (CameraSheet's `scan`) ────
//
// The browser's own BarcodeDetector where it reads every format asked for
// (Chrome on Android, macOS); else the same API over zxing-cpp in
// WebAssembly (`barcode-detector`'s ponyfill) — iOS Safari has none. The
// fallback and its .wasm are loaded only when a scan opens with no native
// reader, the .wasm from strut's own assets (never a CDN).

import type { CameraScanFormat } from "@strut/kit/camera";

export interface Point {
  x: number;
  y: number;
}

/** One code in a frame: its format, its value and its corners in the video's pixels. */
export interface Found {
  format: string;
  value: string;
  corners: Point[];
}

export interface CodeReader {
  detect(source: HTMLVideoElement): Promise<Found[]>;
}

type Detector = { detect(s: unknown): Promise<Array<{ format: string; rawValue: string; cornerPoints?: Point[] }>> };
type DetectorClass = { new (o: { formats: string[] }): Detector; getSupportedFormats?: () => Promise<string[]> };

const wrap = (d: Detector): CodeReader => ({
  detect: async (source) => (await d.detect(source)).map((f) => ({ format: f.format, value: f.rawValue, corners: [...(f.cornerPoints ?? [])] })),
});

/** The browser's own reader when it reads every one of `formats`. */
async function nativeReader(formats: readonly CameraScanFormat[]): Promise<CodeReader | null> {
  const Native = (globalThis as { BarcodeDetector?: DetectorClass }).BarcodeDetector;
  if (!Native?.getSupportedFormats) return null;
  try {
    const supported = await Native.getSupportedFormats();
    return formats.every((f) => supported.includes(f)) ? wrap(new Native({ formats: [...formats] })) : null;
  } catch {
    return null;
  }
}

/** The WebAssembly reader, prepared once for the page. zxing-wasm compares
 *  its overrides shallowly, so a new `locateFile` on every scan would drop the
 *  compiled module and compile the .wasm again. A failed load is forgotten,
 *  so the next scan tries again. */
let fallback: Promise<DetectorClass> | undefined;
function wasmReader(): Promise<DetectorClass> {
  fallback ??= Promise.all([import("barcode-detector/ponyfill"), import("zxing-wasm/reader/zxing_reader.wasm?url")]).then(
    ([{ BarcodeDetector, prepareZXingModule }, { default: wasm }]) => {
      prepareZXingModule({ overrides: { locateFile: (path: string, prefix: string) => (path.endsWith(".wasm") ? wasm : prefix + path) } });
      return BarcodeDetector as unknown as DetectorClass;
    },
    (err: unknown) => {
      fallback = undefined;
      throw err;
    },
  );
  return fallback;
}

/** A reader for `formats`: native first, else zxing-cpp in WebAssembly. */
export async function codeReader(formats: readonly CameraScanFormat[]): Promise<CodeReader> {
  const native = await nativeReader(formats);
  if (native) return native;
  const Fallback = await wasmReader();
  return wrap(new Fallback({ formats: [...formats] }));
}

/** What a scan for `formats` asks the person to point at. */
export function scanTarget(formats: readonly CameraScanFormat[]): "barcode" | "qr" | "any" {
  const twoD = formats.filter((f) => f === "qr_code" || f === "data_matrix" || f === "pdf417").length;
  return twoD === 0 ? "barcode" : twoD === formats.length && formats.includes("qr_code") ? "qr" : "any";
}

/** Where a point of a `video`-sized picture lands in a `box` it fills with
 *  `object-fit: cover` (the viewfinder): scaled to cover, centred, cut. */
export function coverPoint(p: Point, video: { width: number; height: number }, box: { width: number; height: number }): Point {
  const scale = Math.max(box.width / video.width, box.height / video.height);
  return { x: p.x * scale + (box.width - video.width * scale) / 2, y: p.y * scale + (box.height - video.height * scale) / 2 };
}

/** Where a point of a `video`-sized picture lands in a `box` it fits with
 *  `object-fit: contain` (full-frame viewfinder): scaled to fit, centred. */
export function containPoint(p: Point, video: { width: number; height: number }, box: { width: number; height: number }): Point {
  const scale = Math.min(box.width / video.width, box.height / video.height);
  return { x: p.x * scale + (box.width - video.width * scale) / 2, y: p.y * scale + (box.height - video.height * scale) / 2 };
}
