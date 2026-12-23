/** The app's side of the host's camera (./protocol): `available` when the
 *  host offers `experimental["strut/camera"]`; `capture` asks it for a photo
 *  and answers it as a `File`, or null when the person cancelled. No React. */
import { CAMERA_CAPTURE_METHOD, CAMERA_CAPTURE_TIMEOUT_MS, CAMERA_PASS_THROUGH, cameraActionsOf, cameraAutoShutterOf, cameraCapabilityOf, cameraFeedbackOf, cameraFrameOf, cameraPileReviewOf, cameraScanOf, cameraTitle, type CameraCaptureParams, type CameraScanResult, type CameraUndoLastResult } from "./protocol.js";

/** What of the MCP Apps `App` the client uses. */
export interface CameraBridgeApp {
  getHostCapabilities(): unknown;
  request(r: { method: string; params?: Record<string, unknown> }, schema: unknown, options?: { timeout?: number }): Promise<unknown>;
}

/** What `captureOrAction` answers: the photo, the id of the action the
 *  person tapped, the code it read (asked with `scan`), or `{ undoLast: true }`
 *  when the person deleted the last shot from the pile (`pileReview: true`);
 *  null when they cancelled. */
export type CameraOutcome = { photo: File } | { action: string } | CameraScanResult | CameraUndoLastResult | null;

export interface CameraClient {
  available(): boolean;
  /** The host also reads codes (`scan`); a host that does not gets no
   *  `scan` sent, and its camera takes a photo as before. */
  scanAvailable(): boolean;
  /** The photo, or null when cancelled (or an action was tapped: use `captureOrAction` to tell). */
  capture(params?: CameraCaptureParams): Promise<File | null>;
  /** Like `capture`, and tells an action's tap from a cancel. A host that
   *  draws no actions gets none sent: the answer is then a photo or null. */
  captureOrAction(params?: CameraCaptureParams): Promise<CameraOutcome>;
}

const NO_CAMERA_ERROR = "this page's host draws no camera (declare camera in app.yaml's permissions:)";

export function createBridgeCamera(app: CameraBridgeApp): CameraClient {
  const available = () => cameraCapabilityOf(app.getHostCapabilities());
  const captureOrAction = async (params: CameraCaptureParams = {}): Promise<CameraOutcome> => {
    if (!available()) throw new Error(NO_CAMERA_ERROR);
    // A long title is cut to the camera's one line here, as the host would.
    const { actions, ...rest } = params;
    const sent: Record<string, unknown> = typeof rest.title === "string" ? { ...rest, title: cameraTitle(rest.title) } : { ...rest };
    // Actions only to a host that draws them; an older one would refuse the field.
    if (actions?.length && cameraActionsOf(app.getHostCapabilities())) sent["actions"] = actions;
    // Scan likewise: an older host takes the photo, which the page may read itself.
    if (!rest.scan || !cameraScanOf(app.getHostCapabilities())) delete sent["scan"];
    // Pile and haptics likewise: an older host draws no pile and would refuse them.
    if (!cameraFeedbackOf(app.getHostCapabilities())) {
      delete sent["pile"];
      delete sent["haptics"];
    }
    // Auto-shutter likewise: an older host has no timer and would refuse the field.
    if (!rest.autoShutter || !cameraAutoShutterOf(app.getHostCapabilities())) delete sent["autoShutter"];
    // Pile review likewise: an older host has no tappable pile preview and would refuse the field.
    if (!rest.pileReview || !cameraPileReviewOf(app.getHostCapabilities())) delete sent["pileReview"];
    // Frame mode likewise: an older host has no frame option and would refuse the field.
    if (!rest.frame || !cameraFrameOf(app.getHostCapabilities())) delete sent["frame"];
    const r = (await app.request({ method: CAMERA_CAPTURE_METHOD, params: sent }, CAMERA_PASS_THROUGH, { timeout: CAMERA_CAPTURE_TIMEOUT_MS })) as {
      cancelled?: unknown; action?: unknown; undoLast?: unknown; code?: { format?: unknown; value?: unknown }; name?: unknown; mediaType?: unknown; data?: unknown;
    } | undefined;
    if (r && typeof r.action === "string") return { action: r.action };
    if (r && r.undoLast === true) return { undoLast: true };
    if (r && r.code && typeof r.code.value === "string" && typeof r.code.format === "string") return { code: { format: r.code.format, value: r.code.value } } as CameraScanResult;
    if (!r || r.cancelled === true || typeof r.data !== "string") return null;
    const bin = atob(r.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const type = typeof r.mediaType === "string" ? r.mediaType : "image/jpeg";
    return { photo: new File([bytes], typeof r.name === "string" && r.name ? r.name : "photo.jpg", { type }) };
  };
  return {
    available,
    scanAvailable: () => cameraScanOf(app.getHostCapabilities()),
    captureOrAction,
    async capture(params = {}) {
      const o = await captureOrAction(params);
      return o && "photo" in o ? o.photo : null;
    },
  };
}

export const NO_CAMERA: CameraClient = {
  available: () => false,
  scanAvailable: () => false,
  capture: async () => {
    throw new Error(NO_CAMERA_ERROR);
  },
  captureOrAction: async () => {
    throw new Error(NO_CAMERA_ERROR);
  },
};
