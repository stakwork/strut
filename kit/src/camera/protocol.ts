// ── The host's camera ──────────────────────────────────────────────────────
// An app's frame is a sandboxed document with an opaque origin, and a browser
// gives such a document no camera (Chrome: `getUserMedia` → "Invalid security
// origin", whatever the frame's `allow`). So the HOST draws the camera, in its
// own page, as it draws the payment and sign-in sheets: the page asks for a
// photo, the person takes it (or cancels), and the page gets that one photo —
// never the stream. Offered to a page whose app declares `camera` in its
// `permissions:`.

/** What a host puts in `ui/initialize`'s `hostCapabilities.experimental`
 *  when it draws the camera: `{ v: 1 }`, plus `actions: true` when it draws
 *  a page's `actions`, `scan: true` when it reads codes (`scan`),
 *  `feedback: true` when it takes `pile` and `haptics`, `autoShutter: true`
 *  when it offers the hands-free timer, and `frame: true` when it takes
 *  `frame` (`"portrait"` | `"full"`). A host without one refuses that field,
 *  so a client sends each only when the corresponding `*Of` helper says so. */
export const CAMERA_CAPABILITY = "strut/camera";
/** Page → host: take a photo. `{ facing?, maxSide?, title?, review? }` → a
 *  `CameraPhoto`, or `{ cancelled: true }` when the person closed the sheet. */
export const CAMERA_CAPTURE_METHOD = "strut/camera/capture";
/** How long a page waits for the person: they frame the shot. */
export const CAMERA_CAPTURE_TIMEOUT_MS = 10 * 60_000;
/** The longest side of a photo when the page names none, and the most it may name. */
export const CAMERA_DEFAULT_SIDE = 1600;
export const CAMERA_MAX_SIDE = 4096;

/** The most actions a page may add, and the longest label (one line, cut). */
export const CAMERA_ACTIONS_MAX = 2;
export const CAMERA_ACTION_LABEL_MAX = 24;

/** The codes a scan may look for, as the browser's BarcodeDetector names them. */
export const CAMERA_SCAN_FORMATS = ["qr_code", "ean_13", "ean_8", "upc_a", "upc_e", "code_128", "code_39", "itf", "data_matrix", "pdf417"] as const;
export type CameraScanFormat = (typeof CAMERA_SCAN_FORMATS)[number];
/** What a scan looks for when the page names nothing: QR codes and the
 *  barcodes on products and books (an ISBN is an EAN-13). */
export const CAMERA_SCAN_DEFAULT_FORMATS: CameraScanFormat[] = ["qr_code", "ean_13", "ean_8", "upc_a", "upc_e"];
/** The longest code value a host hands over. */
export const CAMERA_SCAN_VALUE_MAX = 4096;

/** Camera framing mode:
 *  - `"full"` (default): full native camera frame with `object-fit: contain`
 *    preview and uncropped full-frame capture — zero hidden margins, works for
 *    both single pages and 2-page spreads without a mode toggle.
 *  - `"portrait"`: 3:4 portrait frame with matching viewfinder and subtle page
 *    guide, cropping the captured image to the visible viewfinder. */
export const CAMERA_FRAMES = ["full", "portrait"] as const;
export type CameraFrame = (typeof CAMERA_FRAMES)[number];

/** Default auto-shutter intervals in seconds, and bounds for custom paces. */
export const CAMERA_AUTO_SHUTTER_DEFAULT_PACES = [2, 3, 4] as const;
export const CAMERA_AUTO_SHUTTER_MIN_SEC = 1;
export const CAMERA_AUTO_SHUTTER_MAX_SEC = 15;
export const CAMERA_AUTO_SHUTTER_MAX_PACES = 4;

/** AUTO-SHUTTER: with `review: false`, an optional hands-free timer in the
 *  viewfinder that fires the shutter at a chosen pace (seconds) until paused
 *  or turned off. Starts Off (manual) unless `defaultSec` names a pace. */
export interface CameraAutoShutter {
  /** Selectable intervals in seconds (whole numbers 1–15, at most 4).
   *  Default: `[2, 3, 4]`. */
  paces?: number[];
  /** Starting pace in seconds; omitted or `0` starts Off (manual). Must be
   *  `0` or one of `paces`. */
  defaultSec?: number;
}

/** Normalized auto-shutter config as the host acts on it (`parseCaptureParams`). */
export interface CameraAutoShutterConfig {
  paces: number[];
  defaultSec: number;
}

/** SCAN MODE: the viewfinder looks for a code as the person points the
 *  camera, frames it, and hands its value over the moment it reads one — no
 *  shutter. The shutter stays, for a photo when no code reads. */
export interface CameraScan {
  /** Which codes to read; `CAMERA_SCAN_DEFAULT_FORMATS` when left out. */
  formats?: CameraScanFormat[];
}

/** What the host answers when it read a code. */
export interface CameraScanResult {
  code: { format: CameraScanFormat; value: string };
}

/** A button the page adds beside the shutter ("Finish book"): tapping it
 *  closes the camera and answers `{ action: id }` instead of a photo. */
export interface CameraAction {
  /** What the page gets back: 1 to 32 of a-z, 0-9, `_` and `-`. */
  id: string;
  /** The button's words, in the page's language. */
  label: string;
}

export interface CameraCaptureParams {
  /** Which camera: the one facing away (a document, the default) or the person. */
  facing?: "environment" | "user";
  /** The photo's longest side in pixels, at most `CAMERA_MAX_SIDE`. */
  maxSide?: number;
  /** A line the sheet shows over the viewfinder ("Fit the whole page in the frame"). */
  title?: string;
  /** Whether the person looks at the photo first (Retake / Use photo), the
   *  default. `false`: the shutter hands the photo over at once — one tap a
   *  photo, for many in a row (the pages of a book). */
  review?: boolean;
  /** Up to `CAMERA_ACTIONS_MAX` buttons beside the shutter on the live
   *  viewfinder (not on the Retake / Use photo screen). Cancel stays. */
  actions?: CameraAction[];
  /** Read a code as well as take a photo: `true`, or which codes. Off by
   *  default; the answer is then `{ code }` when one reads. */
  scan?: boolean | CameraScan;
  /** With `review: false`: each shot flies, as a small card, to a pile
   *  beside the shutter, so the person sees every photo taken go somewhere.
   *  On by default; `false` for none (the flash stays). */
  pile?: boolean;
  /** A light buzz at each shot, and a firmer one when a code reads, where
   *  the page can play one (Peel, a phone's browser). On by default;
   *  `false` for none. */
  haptics?: boolean;
  /** With `review: false`: show a hands-free auto-shutter timer control
   *  (Off / 2s / 3s / 4s, plus pause). Ignored when `review !== false`. */
  autoShutter?: boolean | CameraAutoShutter;
  /** With `review: false` and `pile` enabled: make the bottom-right pile
   *  tappable so the person can preview the most recent shot and choose Keep
   *  or Delete (`{ undoLast: true }`, keeping the camera open). Ignored when
   *  `review !== false` or `pile === false`. */
  pileReview?: boolean;
  /** Viewfinder and capture framing: `"full"` (default, full native camera
   *  frame shown with `object-fit: contain` and zero hidden margins) or
   *  `"portrait"` (3:4 frame matching the visible viewfinder). */
  frame?: CameraFrame;
}

/** A page's capture params as the host acts on them (`parseCaptureParams`):
 *  `scan` is there only when on, with its formats filled in; `autoShutter`
 *  is there only when on and `review` is `false`; `pileReview` is there only
 *  when `true` with `review: false` and `pile` enabled. */
export type CameraCapture = Required<Pick<CameraCaptureParams, "facing" | "maxSide" | "review" | "pile" | "haptics" | "frame">> &
  Pick<CameraCaptureParams, "title" | "actions"> & {
    scan?: { formats: CameraScanFormat[] };
    autoShutter?: CameraAutoShutterConfig;
    pileReview?: boolean;
  };

/** What the host answers when the person tapped one of the page's actions. */
export interface CameraActionResult {
  action: string;
}

/** What the host answers when the person tapped the pile to inspect the last
 *  shot and chose Delete (`pileReview: true`). The sheet stays open so the app
 *  can drop that last photo and ask for the next shot. */
export interface CameraUndoLastResult {
  undoLast: true;
}

/** The photo the person took: a JPEG, base64. */
export interface CameraPhoto {
  name: string;
  mediaType: string;
  data: string;
  width: number;
  height: number;
}

/** Whether the host draws a camera for this page. */
export function cameraCapabilityOf(hostCapabilities: unknown): boolean {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[CAMERA_CAPABILITY];
  return typeof c === "object" && c !== null && (c as { v?: unknown }).v === 1;
}

/** Whether the host also draws a page's `actions`. */
export function cameraActionsOf(hostCapabilities: unknown): boolean {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[CAMERA_CAPABILITY];
  return cameraCapabilityOf(hostCapabilities) && (c as { actions?: unknown }).actions === true;
}

/** Whether the host also takes `pile` and `haptics`. */
export function cameraFeedbackOf(hostCapabilities: unknown): boolean {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[CAMERA_CAPABILITY];
  return cameraCapabilityOf(hostCapabilities) && (c as { feedback?: unknown }).feedback === true;
}

/** Whether the host also reads codes (`scan`). */
export function cameraScanOf(hostCapabilities: unknown): boolean {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[CAMERA_CAPABILITY];
  return cameraCapabilityOf(hostCapabilities) && (c as { scan?: unknown }).scan === true;
}

/** Whether the host also offers the hands-free auto-shutter timer (`autoShutter`). */
export function cameraAutoShutterOf(hostCapabilities: unknown): boolean {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[CAMERA_CAPABILITY];
  return cameraCapabilityOf(hostCapabilities) && (c as { autoShutter?: unknown }).autoShutter === true;
}

/** Whether the host also supports tapping the pile to preview/delete the last shot (`pileReview`). */
export function cameraPileReviewOf(hostCapabilities: unknown): boolean {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[CAMERA_CAPABILITY];
  return cameraCapabilityOf(hostCapabilities) && (c as { pileReview?: unknown }).pileReview === true;
}

/** Whether the host also accepts `frame` (`"portrait"` | `"full"`). */
export function cameraFrameOf(hostCapabilities: unknown): boolean {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[CAMERA_CAPABILITY];
  return cameraCapabilityOf(hostCapabilities) && (c as { frame?: unknown }).frame === true;
}

/** A code as the host hands it over, or null when it is not one a page asked for. */
export function scannedCode(format: unknown, value: unknown, formats: readonly CameraScanFormat[]): CameraScanResult | null {
  if (typeof format !== "string" || !(formats as readonly string[]).includes(format)) return null;
  if (typeof value !== "string" || !value || value.length > CAMERA_SCAN_VALUE_MAX) return null;
  return { code: { format: format as CameraScanFormat, value } };
}

/** An action's label as the camera shows it: one line, cut with "…". */
export function cameraActionLabel(label: string): string {
  const line = label.replace(/\s+/g, " ").trim();
  return line.length > CAMERA_ACTION_LABEL_MAX ? `${line.slice(0, CAMERA_ACTION_LABEL_MAX - 1).trimEnd()}…` : line;
}

/** The longest title the camera shows over its viewfinder. */
export const CAMERA_TITLE_MAX = 120;

/** A title as the camera shows it: one line, at most `CAMERA_TITLE_MAX`
 *  characters, a longer one cut with "…" — a task's whole ask is often
 *  longer, and a photo is never refused for its words. */
export function cameraTitle(title: string): string {
  const line = title.replace(/\s+/g, " ").trim();
  return line.length > CAMERA_TITLE_MAX ? `${line.slice(0, CAMERA_TITLE_MAX - 1).trimEnd()}…` : line;
}

const ACTION_ID = /^[a-z0-9_-]{1,32}$/;

const FIELDS = ["facing", "maxSide", "title", "review", "actions", "scan", "pile", "haptics", "autoShutter", "frame", "pileReview"];

/** A page's `scan`, checked: off, or the formats to read. */
function parseScan(v: unknown): { ok: true; scan?: { formats: CameraScanFormat[] } } | { ok: false; error: string } {
  if (v === undefined || v === false) return { ok: true };
  if (v === true) return { ok: true, scan: { formats: [...CAMERA_SCAN_DEFAULT_FORMATS] } };
  const bad = { ok: false as const, error: `capture: scan is true, false or { formats? }: formats a list of ${CAMERA_SCAN_FORMATS.join(", ")}` };
  if (typeof v !== "object" || v === null || Array.isArray(v)) return bad;
  for (const k of Object.keys(v)) if (k !== "formats") return bad;
  const f = (v as { formats?: unknown }).formats;
  if (f === undefined) return { ok: true, scan: { formats: [...CAMERA_SCAN_DEFAULT_FORMATS] } };
  if (!Array.isArray(f) || !f.length || f.some((x) => !(CAMERA_SCAN_FORMATS as readonly unknown[]).includes(x))) return bad;
  return { ok: true, scan: { formats: [...new Set(f as CameraScanFormat[])] } };
}

/** A page's `autoShutter`, checked: off, or `{ paces, defaultSec }`. */
function parseAutoShutter(v: unknown): { ok: true; autoShutter?: CameraAutoShutterConfig } | { ok: false; error: string } {
  if (v === undefined || v === false) return { ok: true };
  if (v === true) return { ok: true, autoShutter: { paces: [...CAMERA_AUTO_SHUTTER_DEFAULT_PACES], defaultSec: 0 } };
  const bad = {
    ok: false as const,
    error: `capture: autoShutter is true, false or { paces?, defaultSec? }: paces is 1 to ${CAMERA_AUTO_SHUTTER_MAX_PACES} whole seconds (${CAMERA_AUTO_SHUTTER_MIN_SEC}–${CAMERA_AUTO_SHUTTER_MAX_SEC}); defaultSec is 0 or one of paces`,
  };
  if (typeof v !== "object" || v === null || Array.isArray(v)) return bad;
  for (const k of Object.keys(v)) if (k !== "paces" && k !== "defaultSec") return bad;
  const rawPaces = (v as { paces?: unknown }).paces;
  let paces: number[];
  if (rawPaces === undefined) {
    paces = [...CAMERA_AUTO_SHUTTER_DEFAULT_PACES];
  } else {
    if (
      !Array.isArray(rawPaces) ||
      !rawPaces.length ||
      rawPaces.length > CAMERA_AUTO_SHUTTER_MAX_PACES ||
      rawPaces.some((x) => typeof x !== "number" || !Number.isInteger(x) || x < CAMERA_AUTO_SHUTTER_MIN_SEC || x > CAMERA_AUTO_SHUTTER_MAX_SEC)
    ) {
      return bad;
    }
    paces = [...new Set(rawPaces as number[])];
  }
  const rawDefault = (v as { defaultSec?: unknown }).defaultSec;
  const defaultSec = rawDefault === undefined ? 0 : rawDefault;
  if (typeof defaultSec !== "number" || !Number.isInteger(defaultSec) || (defaultSec !== 0 && !paces.includes(defaultSec))) return bad;
  return { ok: true, autoShutter: { paces, defaultSec } };
}

/** A page's capture params, checked: `{ facing?, maxSide?, title?, review?, actions?, scan?, pile?, haptics?, autoShutter?, frame?, pileReview? }` and nothing else. */
export function parseCaptureParams(params: unknown): { ok: true; params: CameraCapture } | { ok: false; error: string } {
  const p = (params ?? {}) as Record<string, unknown>;
  if (typeof p !== "object" || Array.isArray(p)) return { ok: false, error: "capture: params must be an object { facing?, maxSide?, title?, review?, actions?, scan?, pile?, haptics?, autoShutter?, frame?, pileReview? }" };
  for (const k of Object.keys(p)) if (!FIELDS.includes(k)) return { ok: false, error: `capture: unknown field "${k}" (only facing, maxSide, title, review, actions, scan, pile, haptics, autoShutter, frame and pileReview)` };
  if (p["facing"] !== undefined && p["facing"] !== "environment" && p["facing"] !== "user") return { ok: false, error: 'capture: facing is "environment" or "user"' };
  if (p["frame"] !== undefined && !(CAMERA_FRAMES as readonly unknown[]).includes(p["frame"])) return { ok: false, error: 'capture: frame is "full" or "portrait"' };
  const side = p["maxSide"];
  if (side !== undefined && (typeof side !== "number" || !Number.isInteger(side) || side < 64 || side > CAMERA_MAX_SIDE)) return { ok: false, error: `capture: maxSide is a whole number of pixels, 64 to ${CAMERA_MAX_SIDE}` };
  if (p["title"] !== undefined && typeof p["title"] !== "string") return { ok: false, error: "capture: title is text, one line (a longer one is cut)" };
  for (const k of ["review", "pile", "haptics", "pileReview"]) if (p[k] !== undefined && typeof p[k] !== "boolean") return { ok: false, error: `capture: ${k} is true or false` };
  const actions: CameraAction[] = [];
  if (p["actions"] !== undefined) {
    const a = p["actions"];
    if (!Array.isArray(a) || a.length > CAMERA_ACTIONS_MAX) return { ok: false, error: `capture: actions is a list of at most ${CAMERA_ACTIONS_MAX} { id, label }` };
    for (const x of a as Array<Record<string, unknown> | null>) {
      if (typeof x !== "object" || x === null || typeof x["id"] !== "string" || !ACTION_ID.test(x["id"]) || typeof x["label"] !== "string") return { ok: false, error: "capture: each action is { id, label }: id 1 to 32 of a-z, 0-9, _ and -; label text" };
      const label = cameraActionLabel(x["label"]);
      if (!label) return { ok: false, error: "capture: an action's label is not empty" };
      if (actions.some((y) => y.id === x["id"])) return { ok: false, error: `capture: action id "${x["id"]}" is twice` };
      actions.push({ id: x["id"], label });
    }
  }
  const scan = parseScan(p["scan"]);
  if (!scan.ok) return scan;
  const autoShutter = parseAutoShutter(p["autoShutter"]);
  if (!autoShutter.ok) return autoShutter;
  const review = p["review"] !== false;
  const pile = p["pile"] !== false;
  return {
    ok: true,
    params: {
      ...(actions.length ? { actions } : {}),
      ...(scan.scan ? { scan: scan.scan } : {}),
      ...(!review && autoShutter.autoShutter ? { autoShutter: autoShutter.autoShutter } : {}),
      ...(!review && pile && p["pileReview"] === true ? { pileReview: true } : {}),
      facing: (p["facing"] as "environment" | "user" | undefined) ?? "environment",
      maxSide: (side as number | undefined) ?? CAMERA_DEFAULT_SIDE,
      review,
      pile,
      haptics: p["haptics"] !== false,
      frame: (p["frame"] as CameraFrame | undefined) ?? "full",
      ...(typeof p["title"] === "string" && cameraTitle(p["title"]) ? { title: cameraTitle(p["title"]) } : {}),
    },
  };
}

/** The bridge's own schema stand-in: params pass through, checked by each side. */
export const CAMERA_PASS_THROUGH = {
  "~standard": { version: 1 as const, vendor: "strut", validate: (value: unknown) => ({ value }) },
};
