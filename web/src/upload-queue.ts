// ── Persistent outer-host IndexedDB upload queue ────────────────────────────
// Lives in the outer Strut host shell (`AppHost`) because sandboxed app frames
// have an opaque origin and cannot access IndexedDB directly. Scoped by
// `(origin, app, actor, scope)` so different boxes, apps, accounts, and tasks
// never mix. Persists raw Blobs in IndexedDB (`strut-upload-queue`), uploads
// in mobile-friendly chunks via `app/upload` with exponential backoff + jitter,
// restarts from byte 0 on `upload_expired:`, commits via `commitStep`, and
// deletes local Blob bytes immediately once the server confirms the save.

import {
  resolveCommitConfig,
  type QueuedUpload,
  type QueuedUploadMeta,
  type UploadQueueChangedNotification,
  type UploadQueueEnqueueParams,
  type UploadStatus,
} from "../../kit/src/upload-queue/protocol";

export const UPLOAD_QUEUE_DB = "strut-upload-queue";
export const UPLOAD_QUEUE_STORE = "items";
/** Default chunk size for mobile uploads: 512 KB (small enough to survive flaky
 *  mobile links without spinning, fast enough to avoid excessive round-trips). */
export const DEFAULT_CHUNK_BYTES = 512 * 1024;
export const DEFAULT_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_MAX_BACKOFF_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 10;
export const DEFAULT_MAX_EXPIRED_RESTARTS = 3;
export const PREVIEW_MAX_SIDE = 240;

export interface StoredUploadRecord {
  id: string;
  origin: string;
  app: string;
  actor: string;
  scope: string;
  namespaceKey: string;
  partitionKey: string;
  name: string;
  mediaType: string;
  size: number;
  blob: Blob;
  commitStep: string;
  commitConfig: Record<string, unknown>;
  meta?: QueuedUploadMeta;
  uploadId?: string;
  uploadedBytes: number;
  status: UploadStatus;
  retries: number;
  error?: string;
  createdAt: number;
}

export interface UploadQueueStore {
  listByNamespace(namespaceKey: string): Promise<StoredUploadRecord[]>;
  listByPartition(partitionKey: string): Promise<StoredUploadRecord[]>;
  get(id: string): Promise<StoredUploadRecord | undefined>;
  put(record: StoredUploadRecord): Promise<void>;
  delete(id: string): Promise<void>;
}

export const makeNamespaceKey = (origin: string, app: string, actor: string): string =>
  `${origin}\u0000${app}\u0000${actor}`;

export const makePartitionKey = (origin: string, app: string, actor: string, scope: string): string =>
  `${origin}\u0000${app}\u0000${actor}\u0000${scope}`;

/** IndexedDB implementation of `UploadQueueStore`. */
export function createIndexedDbUploadQueueStore(dbName = UPLOAD_QUEUE_DB): UploadQueueStore {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const openDb = (): Promise<IDBDatabase> => {
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          const store = db.objectStoreNames.contains(UPLOAD_QUEUE_STORE)
            ? req.transaction!.objectStore(UPLOAD_QUEUE_STORE)
            : db.createObjectStore(UPLOAD_QUEUE_STORE, { keyPath: "id" });
          if (!store.indexNames.contains("by_namespace")) store.createIndex("by_namespace", "namespaceKey", { unique: false });
          if (!store.indexNames.contains("by_partition")) store.createIndex("by_partition", "partitionKey", { unique: false });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          dbPromise = null;
          reject(req.error);
        };
      });
    }
    return dbPromise;
  };

  const withStore = async <T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await openDb();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(UPLOAD_QUEUE_STORE, mode);
      const req = fn(tx.objectStore(UPLOAD_QUEUE_STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  };

  return {
    async listByNamespace(namespaceKey) {
      const rows = await withStore<StoredUploadRecord[]>("readonly", (s) => s.index("by_namespace").getAll(namespaceKey));
      return (rows ?? []).sort((a, b) => a.createdAt - b.createdAt);
    },
    async listByPartition(partitionKey) {
      const rows = await withStore<StoredUploadRecord[]>("readonly", (s) => s.index("by_partition").getAll(partitionKey));
      return (rows ?? []).sort((a, b) => a.createdAt - b.createdAt);
    },
    async get(id) {
      return withStore<StoredUploadRecord | undefined>("readonly", (s) => s.get(id));
    },
    async put(record) {
      await withStore("readwrite", (s) => s.put(record));
    },
    async delete(id) {
      await withStore("readwrite", (s) => s.delete(id));
    },
  };
}

/** In-memory `UploadQueueStore` for unit tests and environments without IndexedDB. */
export function createMemoryUploadQueueStore(initial: StoredUploadRecord[] = []): UploadQueueStore {
  const map = new Map<string, StoredUploadRecord>();
  for (const r of initial) map.set(r.id, { ...r });
  return {
    async listByNamespace(namespaceKey) {
      return [...map.values()].filter((r) => r.namespaceKey === namespaceKey).sort((a, b) => a.createdAt - b.createdAt);
    },
    async listByPartition(partitionKey) {
      return [...map.values()].filter((r) => r.partitionKey === partitionKey).sort((a, b) => a.createdAt - b.createdAt);
    },
    async get(id) {
      const r = map.get(id);
      return r ? { ...r } : undefined;
    },
    async put(record) {
      map.set(record.id, { ...record });
    },
    async delete(id) {
      map.delete(id);
    },
  };
}

export function isUploadExpiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /upload_expired:/i.test(msg);
}

/** Errors that will not succeed on retry (validation, refusal, conflict, size cap). */
export function isPermanentUploadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (isUploadExpiredError(err)) return false;
  return /step_run refused:|conflict at \d+|is over \d|at most \d+ attachments|is required|not granted|not a valid|unauthorized|forbidden/i.test(msg);
}

function toPublicItem(r: StoredUploadRecord): QueuedUpload {
  return {
    id: r.id,
    scope: r.scope,
    name: r.name,
    mediaType: r.mediaType,
    size: r.size,
    uploadedBytes: r.uploadedBytes,
    status: r.status,
    ...(r.error ? { error: r.error } : {}),
    ...(r.meta ? { meta: r.meta } : {}),
    createdAt: r.createdAt,
  };
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function renderThumbnail(blob: Blob, mediaType: string): Promise<string | null> {
  if (!mediaType.startsWith("image/")) return null;
  try {
    if (typeof createImageBitmap === "function") {
      const bmp = await createImageBitmap(blob);
      try {
        const scale = Math.min(1, PREVIEW_MAX_SIDE / Math.max(bmp.width || 1, bmp.height || 1));
        const w = Math.max(1, Math.round(bmp.width * scale));
        const h = Math.max(1, Math.round(bmp.height * scale));
        if (typeof OffscreenCanvas !== "undefined") {
          const canvas = new OffscreenCanvas(w, h);
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(bmp, 0, 0, w, h);
            const outBlob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.7 });
            return `data:image/jpeg;base64,${await blobToBase64(outBlob)}`;
          }
        }
        if (typeof document !== "undefined") {
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(bmp, 0, 0, w, h);
            return canvas.toDataURL("image/jpeg", 0.7);
          }
        }
      } finally {
        bmp.close();
      }
    }
  } catch {
    // Fall back to direct data URL if image decoding or canvas fails.
  }
  return `data:${mediaType};base64,${await blobToBase64(blob)}`;
}

function makeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `uq-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface HostUploadQueueOptions {
  origin: string;
  app: string;
  actor: string;
  /** Execute a step through the host's MCP relay (`app/upload`, `commitStep`). */
  stepRun: (type: string, config: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  /** Push a `strut/upload-queue/changed` notification to the iframe. */
  onChanged: (event: UploadQueueChangedNotification) => void;
  /** Override storage (defaults to IndexedDB when available, else in-memory). */
  store?: UploadQueueStore;
  chunkBytes?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxRetries?: number;
  maxExpiredRestarts?: number;
  random?: () => number;
  /** Attach `online` and `visibilitychange` listeners automatically (default true). */
  listenWindow?: boolean;
}

export interface HostUploadQueue {
  list(scope: string): Promise<QueuedUpload[]>;
  enqueue(params: UploadQueueEnqueueParams): Promise<QueuedUpload>;
  remove(scope: string, id: string): Promise<boolean>;
  clear(scope: string): Promise<number>;
  retry(scope: string, id?: string): Promise<void>;
  preview(scope: string, id: string): Promise<string | null>;
  /** Resume any persisted items from IndexedDB (called on connect / reconnect). */
  resume(): void;
  /** Stop background work and event listeners without deleting persisted items. */
  close(): void;
}

export function createHostUploadQueue(opts: HostUploadQueueOptions): HostUploadQueue {
  const store = opts.store ?? (typeof indexedDB !== "undefined" ? createIndexedDbUploadQueueStore() : createMemoryUploadQueueStore());
  const chunkBytes = opts.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  const baseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const maxExpiredRestarts = opts.maxExpiredRestarts ?? DEFAULT_MAX_EXPIRED_RESTARTS;
  const random = opts.random ?? Math.random;
  const nsKey = makeNamespaceKey(opts.origin, opts.app, opts.actor);
  const partKey = (scope: string) => makePartitionKey(opts.origin, opts.app, opts.actor, scope);

  const previews = new Map<string, string>();
  const deletedIds = new Set<string>();
  const expiredRestarts = new Map<string, number>();

  let closed = false;
  let running = false;
  let activeId: string | null = null;
  let activeScope: string | null = null;
  let activeAbort: AbortController | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeResolve: (() => void) | null = null;

  const wake = () => {
    if (wakeTimer !== null) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    }
  };

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (closed || ms <= 0) {
        resolve();
        return;
      }
      wakeResolve = resolve;
      wakeTimer = setTimeout(() => {
        wakeTimer = null;
        wakeResolve = null;
        resolve();
      }, ms);
    });

  const emitScope = async (scope: string, completed?: UploadQueueChangedNotification["completed"]) => {
    if (closed) return;
    const records = await store.listByPartition(partKey(scope));
    if (closed) return;
    opts.onChanged({
      scope,
      items: records.map(toPublicItem),
      ...(completed ? { completed } : {}),
    });
  };

  const isDeleted = (id: string) => closed || deletedIds.has(id);

  const processOne = async (initial: StoredUploadRecord): Promise<"done" | "retry" | "failed" | "aborted"> => {
    let rec = { ...initial };
    const ac = new AbortController();
    activeId = rec.id;
    activeScope = rec.scope;
    activeAbort = ac;

    try {
      rec.status = "uploading";
      rec.error = undefined;
      if (isDeleted(rec.id)) return "aborted";
      await store.put(rec);
      await emitScope(rec.scope);

      // Chunk upload loop (at least one call even for 0-byte files).
      while (rec.uploadedBytes < rec.size || (rec.size === 0 && !rec.uploadId)) {
        if (ac.signal.aborted || isDeleted(rec.id)) return "aborted";
        const end = Math.min(rec.size, rec.uploadedBytes + chunkBytes);
        const slice = rec.blob.slice(rec.uploadedBytes, end);
        const data = await blobToBase64(slice);
        if (ac.signal.aborted || isDeleted(rec.id)) return "aborted";

        const out = (await opts.stepRun(
          "app/upload",
          { ...(rec.uploadId ? { upload: rec.uploadId } : {}), at: rec.uploadedBytes, data },
          ac.signal,
        )) as { upload: string; size: number };

        if (ac.signal.aborted || isDeleted(rec.id)) return "aborted";
        rec.uploadId = out.upload;
        rec.uploadedBytes = out.size;
        rec.retries = 0;
        rec.error = undefined;
        await store.put(rec);
        await emitScope(rec.scope);
        if (rec.size === 0) break;
      }

      if (ac.signal.aborted || isDeleted(rec.id)) return "aborted";
      const resolvedConfig = resolveCommitConfig(rec.commitConfig, {
        name: rec.name,
        mediaType: rec.mediaType,
        upload: rec.uploadId!,
      });
      const result = await opts.stepRun(rec.commitStep, resolvedConfig, ac.signal);
      if (ac.signal.aborted || isDeleted(rec.id)) return "aborted";

      // Immediate local cleanup: remove Blob from IndexedDB once server confirms save.
      await store.delete(rec.id);
      previews.delete(rec.id);
      expiredRestarts.delete(rec.id);
      await emitScope(rec.scope, {
        id: rec.id,
        scope: rec.scope,
        name: rec.name,
        ...(rec.meta ? { meta: rec.meta } : {}),
        result,
      });
      return "done";
    } catch (err) {
      if (ac.signal.aborted || isDeleted(rec.id)) return "aborted";
      const message = err instanceof Error ? err.message : String(err);

      if (isUploadExpiredError(err)) {
        const count = (expiredRestarts.get(rec.id) ?? 0) + 1;
        expiredRestarts.set(rec.id, count);
        if (count <= maxExpiredRestarts) {
          // Server upload TTL expired: restart cleanly from byte 0 using persisted Blob.
          rec.uploadId = undefined;
          rec.uploadedBytes = 0;
          rec.status = "queued";
          rec.error = undefined;
          await store.put(rec);
          await emitScope(rec.scope);
          return "done"; // Loop will immediately pick it up from byte 0.
        }
      }

      const permanent = isPermanentUploadError(err);
      rec.retries += 1;
      rec.error = message;
      if (permanent || rec.retries > maxRetries) {
        rec.status = "failed";
        await store.put(rec);
        await emitScope(rec.scope);
        return "failed";
      }

      rec.status = "retrying";
      await store.put(rec);
      await emitScope(rec.scope);
      const delay = Math.min(maxBackoffMs, baseBackoffMs * 2 ** (rec.retries - 1)) * (0.75 + random() * 0.5);
      await sleep(Math.round(delay));
      return "retry";
    } finally {
      if (activeId === rec.id) {
        activeId = null;
        activeScope = null;
        activeAbort = null;
      }
    }
  };

  const pump = async () => {
    if (running || closed) return;
    running = true;
    try {
      while (!closed) {
        const all = await store.listByNamespace(nsKey);
        const next = all.find((r) => r.status === "queued" || r.status === "retrying" || r.status === "uploading");
        if (!next) break;
        await processOne(next);
      }
    } finally {
      running = false;
    }
  };

  const kick = () => {
    if (closed) return;
    wake();
    void pump();
  };

  // Recover any items left in `uploading` from a prior tab close / crash.
  let initialized = false;
  const initPromise = (async () => {
    const all = await store.listByNamespace(nsKey);
    const touchedScopes = new Set<string>();
    for (const rec of all) {
      if (rec.status === "uploading") {
        rec.status = "queued";
        await store.put(rec);
        touchedScopes.add(rec.scope);
      }
    }
    initialized = true;
    for (const s of touchedScopes) await emitScope(s);
    if (all.some((r) => r.status === "queued" || r.status === "retrying")) kick();
  })().catch(() => {
    initialized = true;
  });

  const onOnline = () => {
    if (closed) return;
    kick();
  };
  const onVisibility = () => {
    if (closed) return;
    if (typeof document !== "undefined" && document.visibilityState === "visible") kick();
  };

  const listenWindow = opts.listenWindow !== false;
  if (listenWindow && typeof window !== "undefined") window.addEventListener("online", onOnline);
  if (listenWindow && typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);

  return {
    async list(scope) {
      if (!initialized) await initPromise;
      const rows = await store.listByPartition(partKey(scope));
      return rows.map(toPublicItem);
    },
    async enqueue(params) {
      if (!initialized) await initPromise;
      const bytes = base64ToBytes(params.file.bytes);
      const blob = new Blob([bytes], { type: params.file.mediaType });
      const rec: StoredUploadRecord = {
        id: makeId(),
        origin: opts.origin,
        app: opts.app,
        actor: opts.actor,
        scope: params.scope,
        namespaceKey: nsKey,
        partitionKey: partKey(params.scope),
        name: params.file.name,
        mediaType: params.file.mediaType,
        size: blob.size,
        blob,
        commitStep: params.commitStep,
        commitConfig: params.commitConfig,
        ...(params.meta ? { meta: params.meta } : {}),
        uploadedBytes: 0,
        status: "queued",
        retries: 0,
        createdAt: Date.now(),
      };
      await store.put(rec);
      await emitScope(rec.scope);
      kick();
      return toPublicItem(rec);
    },
    async remove(scope, id) {
      if (!initialized) await initPromise;
      const rec = await store.get(id);
      if (!rec || rec.partitionKey !== partKey(scope)) return false;
      deletedIds.add(id);
      previews.delete(id);
      expiredRestarts.delete(id);
      if (activeId === id) {
        activeAbort?.abort();
        wake();
      }
      await store.delete(id);
      await emitScope(scope);
      return true;
    },
    async clear(scope) {
      if (!initialized) await initPromise;
      const rows = await store.listByPartition(partKey(scope));
      for (const r of rows) {
        deletedIds.add(r.id);
        previews.delete(r.id);
        expiredRestarts.delete(r.id);
      }
      if (activeScope === scope) {
        activeAbort?.abort();
        wake();
      }
      for (const r of rows) await store.delete(r.id);
      await emitScope(scope);
      return rows.length;
    },
    async retry(scope, id) {
      if (!initialized) await initPromise;
      const rows = await store.listByPartition(partKey(scope));
      let changed = false;
      for (const r of rows) {
        if (id && r.id !== id) continue;
        if (r.status === "failed" || r.status === "retrying") {
          r.status = "queued";
          r.retries = 0;
          r.error = undefined;
          expiredRestarts.delete(r.id);
          await store.put(r);
          changed = true;
        }
      }
      if (changed) await emitScope(scope);
      kick();
    },
    async preview(scope, id) {
      if (!initialized) await initPromise;
      const cached = previews.get(id);
      if (cached) return cached;
      const rec = await store.get(id);
      if (!rec || rec.partitionKey !== partKey(scope)) return null;
      const dataUrl = await renderThumbnail(rec.blob, rec.mediaType);
      if (dataUrl && !deletedIds.has(id)) previews.set(id, dataUrl);
      return dataUrl;
    },
    resume() {
      kick();
    },
    close() {
      closed = true;
      activeAbort?.abort();
      wake();
      if (listenWindow && typeof window !== "undefined") window.removeEventListener("online", onOnline);
      if (listenWindow && typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
