// ── Camera viewfinder & capture framing (components/CameraSheet.tsx) ───────
//
// Guarantees preview-to-capture parity: what the person sees inside the
// viewfinder is the exact region saved to the JPEG, with no hidden side
// margins.
//
// Two framing modes (`CameraFrame`):
// - `"full"` (default): full native camera frame (single pages, 2-page spreads,
//   wide shots). Requests a 4:3 native sensor stream, displays the entire frame
//   with `object-fit: contain`, and saves the full uncropped frame 1:1.
// - `"portrait"`: 3:4 portrait frame. Requests a 3:4 portrait stream, displays
//   it with `object-fit: cover` inside an exact 3:4 viewfinder box, and crops
//   the captured frame to the exact visible slice of that box.
//
// Pure geometry helpers, tested without DOM/Preact in ./camera-frame.test.ts.

import type { CameraFrame } from "@strut/kit/camera";

/** Target aspect ratio (width / height) for optional 3:4 portrait framing. */
export const PORTRAIT_ASPECT = 3 / 4;

/** Bounds for the requested viewfinder stream's longest side. */
export const STREAM_MIN_SIDE = 640;
export const STREAM_MAX_SIDE = 1920;

export interface Dimensions {
  width: number;
  height: number;
}

export interface CropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export interface CaptureRect extends CropRect, Dimensions {}

/** The size a frame of `w` × `h` is drawn at so its longest side is at most `max`. */
export function photoSize(w: number, h: number, max: number): Dimensions {
  const scale = Math.min(1, max / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/**
 * What the viewfinder asks the camera for: no more than a shot can use, in a
 * normal non-square sensor aspect ratio matching the requested framing mode.
 *
 * - `"full"` (default): 4:3 native camera aspect (`width = side`, `height = 0.75 * side`)
 *   instead of 1:1 square, displayed with `object-fit: contain` for exact 1:1
 *   preview-to-capture parity.
 * - `"portrait"`: 3:4 portrait (`width = 0.75 * side`, `height = side`).
 */
export function streamSize(maxSide: number, frame: CameraFrame = "full"): { width: { ideal: number }; height: { ideal: number } } {
  const side = Math.max(STREAM_MIN_SIDE, Math.min(STREAM_MAX_SIDE, Math.round(maxSide)));
  const short = Math.round(side * PORTRAIT_ASPECT);
  return frame === "portrait"
    ? { width: { ideal: short }, height: { ideal: side } }
    : { width: { ideal: side }, height: { ideal: short } };
}

/** Stream cache key for `sharedCamera().hold(...)` — distinct per facing, size, and framing mode. */
export function streamKey(facing: "environment" | "user", maxSide: number, frame: CameraFrame = "full"): string {
  const size = streamSize(maxSide, frame);
  return `${facing}:${size.width.ideal}x${size.height.ideal}`;
}

/**
 * The exact source rectangle of `video` that is visible inside `box` when the
 * video is rendered with `object-fit: cover`. Drawing this rectangle to the
 * output canvas guarantees pixel-for-pixel preview-to-capture parity even when
 * the hardware camera delivers a different aspect ratio than requested.
 */
export function visibleCrop(video: Dimensions, box: Dimensions): CropRect {
  if (!(video.width > 0) || !(video.height > 0)) return { sx: 0, sy: 0, sw: 0, sh: 0 };
  const targetAspect = box.width > 0 && box.height > 0 ? box.width / box.height : PORTRAIT_ASPECT;
  const videoAspect = video.width / video.height;
  if (videoAspect > targetAspect) {
    const sw = Math.min(video.width, Math.max(1, Math.round(video.height * targetAspect)));
    return { sx: Math.round((video.width - sw) / 2), sy: 0, sw, sh: video.height };
  }
  const sh = Math.min(video.height, Math.max(1, Math.round(video.width / targetAspect)));
  return { sx: 0, sy: Math.round((video.height - sh) / 2), sw: video.width, sh };
}

/**
 * Source crop and output canvas size for a shutter capture:
 * - `"full"`: uncropped full video frame (matches `object-fit: contain` viewfinder).
 * - `"portrait"`: exact visible slice of the 3:4 viewfinder box (matches `object-fit: cover`).
 */
export function captureCrop(video: Dimensions, box: Dimensions | null, frame: CameraFrame, maxSide: number): CaptureRect {
  const crop: CropRect =
    frame === "full"
      ? { sx: 0, sy: 0, sw: video.width, sh: video.height }
      : visibleCrop(video, box && box.width > 0 && box.height > 0 ? box : { width: 3, height: 4 });
  const out = photoSize(crop.sw, crop.sh, maxSide);
  return { ...crop, ...out };
}
