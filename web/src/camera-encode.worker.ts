// The camera's JPEG encoder, off the main thread (./camera-encode.ts).
// A shot arrives as a bitmap already at the size it will be saved at; it is
// drawn on an OffscreenCanvas and encoded there, so the shutter's tap, the
// flash and the pile never wait on it. On an error the bitmap goes back with
// the reply, so the main thread can still make the photo from that same frame.
import type { EncodeReply, EncodeRequest } from "./camera-encode";

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<EncodeRequest>) => void) | null;
  postMessage(message: EncodeReply, transfer?: Transferable[]): void;
};

scope.onmessage = async ({ data: { id, bitmap, width, height, quality } }) => {
  try {
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d", { alpha: false })!.drawImage(bitmap, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
    bitmap.close();
    scope.postMessage({ id, blob });
  } catch (err) {
    scope.postMessage({ id, error: err instanceof Error ? err.message : String(err), bitmap }, [bitmap]);
  }
};
