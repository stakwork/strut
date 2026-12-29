// ZoomImage's steps and modal pan/zoom/resize geometry, pure.

const STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];
const MODAL_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8];

export const MODAL_MIN_ZOOM = MODAL_STEPS[0]!;
export const MODAL_MAX_ZOOM = MODAL_STEPS[MODAL_STEPS.length - 1]!;
export const MIN_MODAL_W = 360;
export const MIN_MODAL_H = 260;
export const MODAL_MARGIN = 12;

export interface Size {
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ResizeDir = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

/** The next zoom from `zoom` (null: fitted to its box) one step in `dir`:
 *  from fit, in is 100% and out is 50%; past either end it stays there. */
export function zoomStep(zoom: number | null, dir: 1 | -1): number {
  if (zoom === null) return dir > 0 ? 1 : 0.5;
  if (dir > 0) return STEPS.find((s) => s > zoom + 1e-9) ?? STEPS[STEPS.length - 1]!;
  return [...STEPS].reverse().find((s) => s < zoom - 1e-9) ?? STEPS[0]!;
}

/** Clamp a continuous modal zoom level to [MODAL_MIN_ZOOM, MODAL_MAX_ZOOM]. */
export function clampModalZoom(z: number): number {
  if (!Number.isFinite(z)) return 1;
  return Math.min(MODAL_MAX_ZOOM, Math.max(MODAL_MIN_ZOOM, z));
}

/** Step from any continuous modal zoom level to the next/previous preset. */
export function modalZoomStep(scale: number, dir: 1 | -1): number {
  if (dir > 0) return MODAL_STEPS.find((s) => s > scale + 1e-4) ?? MODAL_MAX_ZOOM;
  return [...MODAL_STEPS].reverse().find((s) => s < scale - 1e-4) ?? MODAL_MIN_ZOOM;
}

/** Convert a wheel delta (line/page/pixel) into a smooth multiplicative zoom factor.
 *  Trackpad pinch-to-zoom arrives with `ctrlKey: true` and smaller deltas. */
export function wheelZoomFactor(deltaY: number, ctrlKey: boolean, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 100 : deltaY;
  if (ctrlKey) {
    const clamped = Math.max(-120, Math.min(120, px));
    return Math.exp(-clamped * 0.01);
  }
  const clamped = Math.max(-240, Math.min(240, px));
  return Math.exp(-clamped * 0.0025);
}

/** Scale that fits `image` inside `viewport` (with optional inner padding). */
export function fitScale(viewport: Size, image: Size, pad = 16): number {
  const vw = Math.max(1, viewport.w - pad * 2);
  const vh = Math.max(1, viewport.h - pad * 2);
  if (image.w <= 0 || image.h <= 0 || viewport.w <= 0 || viewport.h <= 0) return 1;
  return clampModalZoom(Math.min(vw / image.w, vh / image.h));
}

/** Pan offset that centers `image` at `scale` inside `viewport`. */
export function centerPan(viewport: Size, image: Size, scale: number): Point {
  return {
    x: (viewport.w - image.w * scale) / 2,
    y: (viewport.h - image.h * scale) / 2,
  };
}

/** Keep the image centered when smaller than the viewport, or edge-bounded when larger. */
export function clampPan(pan: Point, viewport: Size, image: Size, scale: number): Point {
  const sw = image.w * scale;
  const sh = image.h * scale;
  const x = sw <= viewport.w ? (viewport.w - sw) / 2 : Math.min(0, Math.max(viewport.w - sw, pan.x));
  const y = sh <= viewport.h ? (viewport.h - sh) / 2 : Math.min(0, Math.max(viewport.h - sh, pan.y));
  return { x, y };
}

/** Zoom toward/away from `point` (viewport-relative) so the pixel under the cursor stays put. */
export function zoomAroundPoint(opts: {
  pan: Point;
  scale: number;
  nextScale: number;
  point: Point;
  viewport: Size;
  image: Size;
}): { scale: number; pan: Point } {
  const scale = clampModalZoom(opts.nextScale);
  const ratio = opts.scale > 0 ? scale / opts.scale : 1;
  const raw = {
    x: opts.point.x - (opts.point.x - opts.pan.x) * ratio,
    y: opts.point.y - (opts.point.y - opts.pan.y) * ratio,
  };
  return { scale, pan: clampPan(raw, opts.viewport, opts.image, scale) };
}

/** Default modal rectangle: most of the screen (~92% × 90%), centered. */
export function defaultModalRect(win: Size): Rect {
  const maxW = Math.max(1, win.w - MODAL_MARGIN * 2);
  const maxH = Math.max(1, win.h - MODAL_MARGIN * 2);
  const minW = Math.min(MIN_MODAL_W, maxW);
  const minH = Math.min(MIN_MODAL_H, maxH);
  const w = Math.min(maxW, Math.max(minW, Math.round(win.w * 0.92)));
  const h = Math.min(maxH, Math.max(minH, Math.round(win.h * 0.9)));
  return {
    x: Math.round((win.w - w) / 2),
    y: Math.round((win.h - h) / 2),
    w,
    h,
  };
}

/** Clamp an existing modal rectangle to stay within the window. */
export function clampModalRect(rect: Rect, win: Size): Rect {
  const maxW = Math.max(1, win.w - MODAL_MARGIN * 2);
  const maxH = Math.max(1, win.h - MODAL_MARGIN * 2);
  const minW = Math.min(MIN_MODAL_W, maxW);
  const minH = Math.min(MIN_MODAL_H, maxH);
  const w = Math.min(maxW, Math.max(minW, Math.round(rect.w)));
  const h = Math.min(maxH, Math.max(minH, Math.round(rect.h)));
  const x = Math.min(win.w - MODAL_MARGIN - w, Math.max(MODAL_MARGIN, Math.round(rect.x)));
  const y = Math.min(win.h - MODAL_MARGIN - h, Math.max(MODAL_MARGIN, Math.round(rect.y)));
  return { x, y, w, h };
}

/** Resize a modal rectangle from any edge or corner while keeping the opposite edge anchored. */
export function resizeModalRect(start: Rect, dir: ResizeDir, dx: number, dy: number, win: Size): Rect {
  const maxW = Math.max(1, win.w - MODAL_MARGIN * 2);
  const maxH = Math.max(1, win.h - MODAL_MARGIN * 2);
  const minW = Math.min(MIN_MODAL_W, maxW);
  const minH = Math.min(MIN_MODAL_H, maxH);

  let left = start.x;
  let right = start.x + start.w;
  let top = start.y;
  let bottom = start.y + start.h;

  if (dir.includes("e")) {
    right = Math.min(win.w - MODAL_MARGIN, Math.max(left + minW, start.x + start.w + dx));
  }
  if (dir.includes("w")) {
    left = Math.max(MODAL_MARGIN, Math.min(right - minW, start.x + dx));
  }
  if (dir.includes("s")) {
    bottom = Math.min(win.h - MODAL_MARGIN, Math.max(top + minH, start.y + start.h + dy));
  }
  if (dir.includes("n")) {
    top = Math.max(MODAL_MARGIN, Math.min(bottom - minH, start.y + dy));
  }

  return {
    x: Math.round(left),
    y: Math.round(top),
    w: Math.round(right - left),
    h: Math.round(bottom - top),
  };
}

/** Move a modal rectangle by (dx, dy), clamped to the window bounds. */
export function moveModalRect(start: Rect, dx: number, dy: number, win: Size): Rect {
  return clampModalRect({ ...start, x: start.x + dx, y: start.y + dy }, win);
}

/** Next gallery index in `dir` (-1 previous, +1 next), or null when single-image or at a boundary. */
export function galleryStep(index: number, count: number, dir: -1 | 1): number | null {
  if (count <= 1) return null;
  const next = index + dir;
  return next >= 0 && next < count ? next : null;
}
