/** `useCamera` (./camera): a photo the person takes in the HOST's camera
 *  sheet — an app's frame gets no camera of its own. */
import { useStrutCamera } from "./provider.js";
import type { CameraCaptureParams } from "./camera/protocol.js";
import type { CameraOutcome } from "./camera/client.js";

export interface UseCamera {
  /** The host draws a camera for this page (its app declares `camera`). */
  available: boolean;
  /** Open the host's camera; the photo the person took as a JPEG `File`, or
   *  null when they cancelled. Call it on a click. */
  capture(params?: CameraCaptureParams): Promise<File | null>;
  /** The host also reads codes: `captureOrAction({ scan: true })` may then
   *  answer `{ code: { format, value } }` with no shutter press. */
  scanAvailable: boolean;
  /** Like `capture`, with `params.actions` (buttons beside the shutter) and
   *  `params.scan` (read a barcode or QR code): the photo, the id of the
   *  action tapped, the code read, or null when cancelled. */
  captureOrAction(params?: CameraCaptureParams): Promise<CameraOutcome>;
}

export function useCamera(): UseCamera {
  const camera = useStrutCamera();
  return { available: camera.available(), scanAvailable: camera.scanAvailable(), capture: camera.capture, captureOrAction: camera.captureOrAction };
}
