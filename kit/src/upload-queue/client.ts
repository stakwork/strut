/** The app's UPLOAD QUEUE CLIENT (./protocol): an app page's side over the
 *  MCP Apps bridge (`strut/upload-queue/*`). Enqueues files into the outer
 *  Strut host shell's persistent IndexedDB queue and listens for live
 *  `strut/upload-queue/changed` notifications. No React, no DOM dependency. */
import {
  UPLOAD_QUEUE_CHANGED_METHOD,
  UPLOAD_QUEUE_CLEAR_METHOD,
  UPLOAD_QUEUE_ENQUEUE_METHOD,
  UPLOAD_QUEUE_LIST_METHOD,
  UPLOAD_QUEUE_PASS_THROUGH,
  UPLOAD_QUEUE_PREVIEW_METHOD,
  UPLOAD_QUEUE_REMOVE_METHOD,
  UPLOAD_QUEUE_RETRY_METHOD,
  uploadQueueCapabilityOf,
  type QueuedUpload,
  type QueuedUploadMeta,
  type UploadQueueChangedNotification,
} from "./protocol.js";

/** Timeout for host queue RPCs (enqueue may serialize a multi-MB photo). */
export const UPLOAD_QUEUE_TIMEOUT_MS = 30_000;

export interface UploadQueueBridgeApp {
  getHostCapabilities(): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  request(request: { method: string; params?: Record<string, unknown> }, resultSchema: any, options?: { timeout?: number }): Promise<unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setNotificationHandler(method: string, schemas: any, handler: (params: any) => void): void;
}

export interface EnqueueUploadInput {
  file: File | Blob;
  name?: string;
  mediaType?: string;
  commitStep: string;
  commitConfig: Record<string, unknown>;
  meta?: QueuedUploadMeta;
}

export interface UploadQueueClient {
  available(): boolean;
  list(scope: string): Promise<QueuedUpload[]>;
  enqueue(scope: string, input: EnqueueUploadInput): Promise<QueuedUpload>;
  remove(scope: string, id: string): Promise<boolean>;
  clear(scope: string): Promise<number>;
  retry(scope: string, id?: string): Promise<void>;
  preview(scope: string, id: string): Promise<string | null>;
  subscribe(scope: string, listener: (event: UploadQueueChangedNotification) => void): () => void;
}

const NO_UPLOAD_QUEUE_ERROR = "this page's host provides no persistent upload queue";

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Construct BEFORE `app.connect()` so no `strut/upload-queue/changed`
 *  notification is missed. */
export function createBridgeUploadQueue(app: UploadQueueBridgeApp): UploadQueueClient {
  const listeners = new Map<string, Set<(event: UploadQueueChangedNotification) => void>>();
  const available = () => !!uploadQueueCapabilityOf(app.getHostCapabilities());
  const ask = <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (!available()) return Promise.reject(new Error(NO_UPLOAD_QUEUE_ERROR));
    return app.request({ method, params }, UPLOAD_QUEUE_PASS_THROUGH, { timeout: UPLOAD_QUEUE_TIMEOUT_MS }) as Promise<T>;
  };

  app.setNotificationHandler(UPLOAD_QUEUE_CHANGED_METHOD, { params: UPLOAD_QUEUE_PASS_THROUGH }, (params: unknown) => {
    const event = params as UploadQueueChangedNotification | undefined;
    if (!event || typeof event !== "object" || typeof event.scope !== "string" || !Array.isArray(event.items)) return;
    const set = listeners.get(event.scope);
    if (!set) return;
    for (const fn of [...set]) fn(event);
  });

  return {
    available,
    async list(scope) {
      const res = await ask<{ items?: QueuedUpload[] }>(UPLOAD_QUEUE_LIST_METHOD, { scope });
      return Array.isArray(res?.items) ? res.items : [];
    },
    async enqueue(scope, input) {
      const name = input.name?.trim() || (typeof File !== "undefined" && input.file instanceof File && input.file.name) || "upload.bin";
      const mediaType = input.mediaType?.trim() || input.file.type || "application/octet-stream";
      const bytes = await blobToBase64(input.file);
      const res = await ask<{ item: QueuedUpload }>(UPLOAD_QUEUE_ENQUEUE_METHOD, {
        scope,
        commitStep: input.commitStep,
        commitConfig: input.commitConfig,
        file: { name, mediaType, bytes },
        ...(input.meta ? { meta: input.meta } : {}),
      });
      return res.item;
    },
    async remove(scope, id) {
      const res = await ask<{ removed?: boolean }>(UPLOAD_QUEUE_REMOVE_METHOD, { scope, id });
      return res?.removed === true;
    },
    async clear(scope) {
      const res = await ask<{ removed?: number }>(UPLOAD_QUEUE_CLEAR_METHOD, { scope });
      return typeof res?.removed === "number" ? res.removed : 0;
    },
    async retry(scope, id) {
      await ask<{ ok?: boolean }>(UPLOAD_QUEUE_RETRY_METHOD, { scope, ...(id ? { id } : {}) });
    },
    async preview(scope, id) {
      const res = await ask<{ dataUrl?: string | null }>(UPLOAD_QUEUE_PREVIEW_METHOD, { scope, id });
      return typeof res?.dataUrl === "string" && res.dataUrl ? res.dataUrl : null;
    },
    subscribe(scope, listener) {
      let set = listeners.get(scope);
      if (!set) {
        set = new Set();
        listeners.set(scope, set);
      }
      set.add(listener);
      return () => {
        set!.delete(listener);
        if (set!.size === 0) listeners.delete(scope);
      };
    },
  };
}

export const NO_UPLOAD_QUEUE: UploadQueueClient = {
  available: () => false,
  list: async () => [],
  enqueue: async () => {
    throw new Error(NO_UPLOAD_QUEUE_ERROR);
  },
  remove: async () => false,
  clear: async () => 0,
  retry: async () => {},
  preview: async () => null,
  subscribe: () => () => {},
};
