// ── The camera's JPEG, made off the main thread (components/CameraSheet.tsx) ─
//
// A shot used to be drawn on a full-size canvas and encoded with `toBlob` on
// the page's own thread. On Android (a Pixel's Chrome, Peel's web view) that
// is a GPU-to-CPU read and a CPU encode taking a couple of seconds, with the
// shutter greyed out meanwhile. Now the frame is grabbed as a bitmap — already
// scaled, by the browser, to the size it will be saved at — and sent to a
// module worker (./camera-encode.worker.ts) that encodes it on an
// OffscreenCanvas. The page only waits on a message.
//
// Anything missing (Worker, OffscreenCanvas.convertToBlob, createImageBitmap),
// a worker that will not start, stops, or answers an error: the photo is made
// the old way, on a canvas, from the same frame where it still is. A shot is
// never lost to the worker.

/** What the worker is sent: a bitmap (transferred) to encode at this size. */
export interface EncodeRequest {
  id: number;
  bitmap: ImageBitmap;
  width: number;
  height: number;
  quality: number;
}
/** What it answers, by `id`; an error brings the bitmap back. */
export type EncodeReply = { id: number; blob: Blob } | { id: number; error: string; bitmap?: ImageBitmap };

/** What of a `Worker` the encoder uses. */
export interface WorkerLike {
  postMessage(message: EncodeRequest, transfer: Transferable[]): void;
  onmessage: ((e: { data: EncodeReply }) => void) | null;
  onerror: ((e: unknown) => void) | null;
}

type Size = { width: number; height: number };
type Canvas = CanvasImageSource & Size;

/** Handed the frame the shot is made from, once there is one: the pile's card is drawn from it. */
export type OnFrame = (frame: CanvasImageSource, width: number, height: number) => void;

/** What the encoder needs of the browser, so it is tested without one. */
export interface EncodeEnv {
  /** The worker, or null where this browser cannot run it. May throw. */
  startWorker(): WorkerLike | null;
  /** The frame as a bitmap at `size`, asked for now; null where there is no createImageBitmap. */
  grab(video: HTMLVideoElement, size: Size): Promise<ImageBitmap> | null;
  /** The old way: `source` drawn on a canvas at `size`, then its JPEG. */
  draw(source: CanvasImageSource, size: Size): Canvas;
  toBlob(canvas: Canvas, quality: number): Promise<Blob | null>;
  /** A timing mark: what step took `ms`. */
  mark(step: string, ms: number): void;
}

/** A worker that answers nothing for this long is given up on; the photo is made on the page. */
export const ENCODE_TIMEOUT_MS = 15000;

/** 'medium', not 'high': 'high' is the slow resampler, and the frame is only
 *  scaled down a little (a 1920 stream to 1600). It is at least as good as the
 *  canvas's own default (bilinear), which the shot used before. */
const RESIZE_QUALITY = "medium" as const;

export function createFrameEncoder(env: EncodeEnv, timeoutMs = ENCODE_TIMEOUT_MS) {
  // undefined: not started yet; null: not available (or stopped), use canvases.
  let worker: WorkerLike | null | undefined;
  let nextId = 0;
  const pending = new Map<number, { resolve: (r: EncodeReply) => void; reject: (e: Error) => void }>();

  const failAll = (why: string) => {
    for (const p of [...pending.values()]) p.reject(new Error(why));
    pending.clear();
  };
  const start = (): WorkerLike | null => {
    if (worker !== undefined) return worker;
    try {
      const w = env.startWorker();
      if (w) {
        w.onmessage = ({ data }) => {
          const p = pending.get(data.id);
          if (!p) return;
          pending.delete(data.id);
          p.resolve(data);
        };
        w.onerror = () => {
          worker = null;
          failAll("the encoder stopped");
        };
      }
      worker = w;
    } catch {
      worker = null;
    }
    return worker;
  };
  const ask = (w: WorkerLike, bitmap: ImageBitmap, size: Size, quality: number) =>
    new Promise<EncodeReply>((resolve, reject) => {
      const id = ++nextId;
      const done = () => clearTimeout(timer);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("the encoder timed out"));
      }, timeoutMs);
      pending.set(id, { resolve: (r) => (done(), resolve(r)), reject: (e) => (done(), reject(e)) });
      try {
        w.postMessage({ id, bitmap, width: size.width, height: size.height, quality }, [bitmap]);
      } catch (err) {
        pending.delete(id);
        done();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

  /** The shot's JPEG at `size`. The frame is taken synchronously, before this
   *  returns: call it in the tap's handler, before the video is paused. */
  function encode(video: HTMLVideoElement, size: Size, quality: number, onFrame?: OnFrame): Promise<Blob | null> {
    const t0 = performance.now();
    // The pile's card is made from the frame once, from whichever the shot is made from.
    let shown = false;
    const show: OnFrame = (frame, w, h) => {
      if (shown) return;
      shown = true;
      try {
        onFrame?.(frame, w, h);
      } catch {
        // A card that fails to draw is not a lost photo.
      }
    };
    const viaCanvas = async (source: CanvasImageSource) => {
      const canvas = env.draw(source, size);
      show(canvas, canvas.width, canvas.height);
      const blob = await env.toBlob(canvas, quality);
      env.mark("encode (canvas)", performance.now() - t0);
      return blob;
    };
    const w = start();
    let grab: Promise<ImageBitmap> | null = null;
    try {
      grab = w ? env.grab(video, size) : null;
    } catch {
      // Treated as no bitmap: the canvas path below.
    }
    // No bitmap to send: the old path, from the video, still inside the tap.
    if (!w || !grab) return viaCanvas(video);
    return (async () => {
      let bitmap: ImageBitmap;
      try {
        bitmap = await grab;
      } catch {
        return viaCanvas(video);
      }
      env.mark("grab", performance.now() - t0);
      show(bitmap, bitmap.width, bitmap.height);
      let reply: EncodeReply;
      try {
        reply = await ask(w, bitmap, size, quality);
      } catch {
        // No answer: the frame is with the worker, or lost; the video is the next best.
        return viaCanvas(video);
      }
      if ("blob" in reply) {
        env.mark("encode (worker)", performance.now() - t0);
        return reply.blob;
      }
      // The worker could not: make it here, from the very frame it sent back.
      const frame = reply.bitmap;
      try {
        return await viaCanvas(frame ?? video);
      } finally {
        frame?.close();
      }
    })();
  }

  return { encode: (...args: Parameters<typeof encode>) => encode(...args).catch(() => null) };
}

/** A timing, readable on a phone through remote debugging (Chrome's Verbose
 *  level) and in the performance timeline as `camera:<step>`. Cheap. */
export function cameraMark(step: string, ms: number): void {
  console.debug(`[camera] ${step} ${Math.round(ms)} ms`);
  try {
    performance.measure(`camera:${step}`, { start: performance.now() - ms, end: performance.now() });
  } catch {
    // No timeline here: the line above is enough.
  }
}

function browserEnv(): EncodeEnv {
  const canWorker =
    typeof Worker !== "undefined" &&
    typeof OffscreenCanvas !== "undefined" &&
    typeof OffscreenCanvas.prototype?.convertToBlob === "function" &&
    typeof createImageBitmap === "function";
  return {
    // `new Worker(new URL(...), import.meta.url)` written out whole: Vite finds and bundles the worker by it.
    startWorker: () => (canWorker ? (new Worker(new URL("./camera-encode.worker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike) : null),
    grab: (video, size) =>
      typeof createImageBitmap === "function"
        ? createImageBitmap(video, { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: RESIZE_QUALITY })
        : null,
    draw: (source, size) => {
      const c = document.createElement("canvas");
      c.width = size.width;
      c.height = size.height;
      c.getContext("2d", { alpha: false })!.drawImage(source, 0, 0, size.width, size.height);
      return c;
    },
    toBlob: (canvas, quality) => new Promise((resolve) => (canvas as HTMLCanvasElement).toBlob(resolve, "image/jpeg", quality)),
    mark: cameraMark,
  };
}

let shared: ReturnType<typeof createFrameEncoder> | undefined;

/** The JPEG of the video's current frame at `size` (its longest side at most the page's `maxSide`).
 *  Call it in the tap's handler, before pausing the video: the frame is taken before it returns.
 *  The worker is made on the first shot and kept for the page's life. */
export function encodeFrame(video: HTMLVideoElement, size: Size, quality: number, onFrame?: OnFrame): Promise<Blob | null> {
  return (shared ??= createFrameEncoder(browserEnv())).encode(video, size, quality, onFrame);
}
