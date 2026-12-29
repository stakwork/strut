// ── The host's persistent upload queue (@strut/kit/upload-queue) ────────────
// An app's frame has an opaque origin and no IndexedDB, so the page around it
// keeps the files an app queues: stored here, sent in parts with `app/upload`,
// then named to the app's own step (`commitStep`), then deleted. In order, one
// at a time, so files are saved in the order they were added. One queue per
// server, app and person.
//
// What went wrong decides what happens next:
// - nothing answered (no signal, the server restarting): tried again for as
//   long as it takes, sooner when the signal is back or the page is looked at;
// - the server refused (`UploadRefused`): `failed`, with its reason, and the
//   next file goes. The person retries or removes it;
// - its parts are gone from the server, or are not what was sent: from byte 0.
//
// The bytes are an ArrayBuffer in a store of their own, never a Blob beside
// the record: WebKit stores no Blob in a private session (Peel opens a linked
// server's page in one), and one read back after a restart cannot be read
// again once its record is written over.

import {
  resolveCommitConfig,
  type QueuedUpload,
  type QueuedUploadMeta,
  type UploadQueueChangedNotification,
  type UploadQueueCompleted,
  type UploadQueueEnqueueParams,
  type UploadStatus,
} from "../../kit/src/upload-queue/protocol";

export const UPLOAD_QUEUE_DB = "strut-upload-queue";
/** One part: small enough to get through on a weak signal. */
export const DEFAULT_CHUNK_BYTES = 512 * 1024;
export const DEFAULT_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_MAX_BACKOFF_MS = 30_000;
/** How often one file starts over because its parts were gone or mixed up. */
export const MAX_RESTARTS = 3;
/** A file the server refused is deleted from this device after this long: its
 *  task may be over, and then no page shows it again. */
export const KEEP_FAILED_MS = 7 * 24 * 60 * 60 * 1000;
export const PREVIEW_MAX_SIDE = 240;

/** The server answered, and the answer was no. Any other error means nothing answered. */
export class UploadRefused extends Error {}

export interface StoredUpload {
  id: string;
  /** Whose queue it is in: the server, the app and the person. */
  namespace: string;
  scope: string;
  name: string;
  mediaType: string;
  size: number;
  commitStep: string;
  commitConfig: Record<string, unknown>;
  meta?: QueuedUploadMeta;
  uploadId?: string;
  uploadedBytes: number;
  restarts: number;
  status: UploadStatus;
  error?: string;
  createdAt: number;
}

export interface UploadQueueStore {
  /** Oldest first. */
  list(namespace: string): Promise<StoredUpload[]>;
  add(record: StoredUpload, bytes: ArrayBuffer): Promise<void>;
  /** Change a record; false when it is no longer there (removed, here or in another tab). */
  patch(id: string, changes: Partial<StoredUpload>): Promise<boolean>;
  bytes(id: string): Promise<ArrayBuffer | undefined>;
  remove(id: string): Promise<void>;
}

const oldestFirst = (a: StoredUpload, b: StoredUpload) => a.createdAt - b.createdAt;

export function createIndexedDbUploadQueueStore(): UploadQueueStore {
  let opening: Promise<IDBDatabase> | null = null;
  const open = () =>
    (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(UPLOAD_QUEUE_DB, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore("items", { keyPath: "id" }).createIndex("by_namespace", "namespace");
        req.result.createObjectStore("bytes");
      };
      req.onsuccess = () => {
        // iOS drops the connection of a page left in the background: open another.
        req.result.onclose = () => (opening = null);
        resolve(req.result);
      };
      req.onerror = () => {
        opening = null;
        reject(req.error);
      };
    }));
  /** One transaction, settled once it is on disk: a full disk fails it only then. */
  const tx = async <T>(mode: IDBTransactionMode, work: (items: IDBObjectStore, bytes: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const t = db.transaction(["items", "bytes"], mode);
      const req = work(t.objectStore("items"), t.objectStore("bytes"));
      t.oncomplete = () => resolve(req.result);
      t.onabort = () => reject(t.error ?? req.error ?? new Error("the file could not be stored on this device"));
    });
  };
  return {
    async list(namespace) {
      return (await tx<StoredUpload[]>("readonly", (items) => items.index("by_namespace").getAll(namespace))).sort(oldestFirst);
    },
    async add(record, bytes) {
      await tx("readwrite", (items, files) => {
        files.put(bytes, record.id);
        return items.put(record);
      });
    },
    async patch(id, changes) {
      const had = await tx<StoredUpload | undefined>("readwrite", (items) => {
        const got = items.get(id);
        got.onsuccess = () => {
          if (got.result) items.put({ ...got.result, ...changes });
        };
        return got;
      });
      return !!had;
    },
    bytes: (id) => tx<ArrayBuffer | undefined>("readonly", (_items, files) => files.get(id)),
    async remove(id) {
      await tx("readwrite", (items, files) => {
        files.delete(id);
        return items.delete(id);
      });
    },
  };
}

/** For tests, and a browser with no IndexedDB. */
export function createMemoryUploadQueueStore(): UploadQueueStore {
  const items = new Map<string, StoredUpload>();
  const files = new Map<string, ArrayBuffer>();
  return {
    list: async (namespace) => [...items.values()].filter((r) => r.namespace === namespace).map((r) => ({ ...r })).sort(oldestFirst),
    async add(record, bytes) {
      items.set(record.id, { ...record });
      files.set(record.id, bytes);
    },
    async patch(id, changes) {
      const had = items.get(id);
      if (had) items.set(id, { ...had, ...changes });
      return !!had;
    },
    bytes: async (id) => files.get(id),
    async remove(id) {
      items.delete(id);
      files.delete(id);
    },
  };
}

const publicItem = (r: StoredUpload): QueuedUpload => ({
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
});

function fromBase64(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** A small picture of a queued photo; the file itself where it cannot be drawn; null for no picture. */
async function thumbnail(bytes: ArrayBuffer, mediaType: string): Promise<string | null> {
  if (!mediaType.startsWith("image/")) return null;
  try {
    const bmp = await createImageBitmap(new Blob([bytes], { type: mediaType }));
    try {
      const scale = Math.min(1, PREVIEW_MAX_SIDE / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bmp.width * scale));
      canvas.height = Math.max(1, Math.round(bmp.height * scale));
      canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/jpeg", 0.7);
    } finally {
      bmp.close();
    }
  } catch {
    return `data:${mediaType};base64,${toBase64(new Uint8Array(bytes))}`;
  }
}

export interface HostUploadQueueOptions {
  origin: string;
  app: string;
  actor: string;
  /** Run a step as the app's viewer. Throws `UploadRefused` when the server
   *  answered no, any other error when nothing answered. */
  stepRun: (type: string, config: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  /** Tell the page what its scope holds now. */
  onChanged: (event: UploadQueueChangedNotification) => void;
  store?: UploadQueueStore;
  chunkBytes?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface HostUploadQueue {
  list(scope: string): Promise<QueuedUpload[]>;
  enqueue(params: UploadQueueEnqueueParams): Promise<QueuedUpload>;
  remove(scope: string, id: string): Promise<boolean>;
  clear(scope: string): Promise<number>;
  retry(scope: string, id?: string): Promise<void>;
  preview(scope: string, id: string): Promise<string | null>;
  /** Someone signed in or out: their own queue from now on. The other person's waits for them. */
  setActor(actor: string): void;
  /** Stop sending. What is queued stays on the device. */
  close(): void;
}

export function createHostUploadQueue(opts: HostUploadQueueOptions): HostUploadQueue {
  const store = opts.store ?? (typeof indexedDB === "undefined" ? createMemoryUploadQueueStore() : createIndexedDbUploadQueueStore());
  const chunkBytes = opts.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  const baseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const namespaceOf = (actor: string) => [opts.origin, opts.app, actor].join("\u0000");

  let namespace = namespaceOf(opts.actor);
  /** The scopes the page has asked about: told again when another tab sent something. */
  const scopes = new Set<string>();
  const previews = new Map<string, string>();
  const closing = new AbortController();
  let active: { id: string; parts: AbortController } | null = null;
  let running = false;
  let again = false;
  let misses = 0;
  let lastAdded = 0;
  let endPause = () => {};

  const closed = () => closing.signal.aborted;
  const inScope = async (scope: string) => (await store.list(namespace)).filter((r) => r.scope === scope);
  const tell = async (scope: string, completed?: UploadQueueCompleted) => {
    const items = (await inScope(scope)).map(publicItem);
    if (!closed()) opts.onChanged({ scope, items, ...(completed ? { completed } : {}) });
  };

  /** Send one file. True: go on with the next; false: nothing answered, so pause first. */
  const send = async (rec: StoredUpload): Promise<boolean> => {
    const parts = new AbortController();
    active = { id: rec.id, parts };
    const update = async (changes: Partial<StoredUpload>) => {
      Object.assign(rec, changes);
      if (!(await store.patch(rec.id, changes))) parts.abort();
      parts.signal.throwIfAborted();
      await tell(rec.scope);
    };
    const fromTheStart = { uploadId: undefined, uploadedBytes: 0 };
    try {
      await update({ status: "uploading", error: undefined });
      const bytes = await store.bytes(rec.id);
      if (!bytes) return true;
      while (!rec.uploadId || rec.uploadedBytes < rec.size) {
        const at = rec.uploadedBytes;
        const data = toBase64(new Uint8Array(bytes, at, Math.min(chunkBytes, rec.size - at)));
        const out = (await opts.stepRun("app/upload", { ...(rec.uploadId ? { upload: rec.uploadId } : {}), at, data }, parts.signal)) as { upload: string; size: number };
        misses = 0;
        await update({ uploadId: out.upload, uploadedBytes: out.size });
      }
      // Never aborted: once asked, the server may save it, and the page should hear so.
      const result = await opts.stepRun(rec.commitStep, resolveCommitConfig(rec.commitConfig, { name: rec.name, mediaType: rec.mediaType, upload: rec.uploadId }));
      misses = 0;
      await store.remove(rec.id);
      previews.delete(rec.id);
      await tell(rec.scope, { id: rec.id, scope: rec.scope, name: rec.name, ...(rec.meta ? { meta: rec.meta } : {}), result });
      return true;
    } catch (err) {
      if (closed() || parts.signal.aborted) return true;
      const refused = err instanceof UploadRefused;
      const startOver = refused && rec.restarts < MAX_RESTARTS && /upload_expired:|conflict at \d+/.test(err.message);
      await update(
        !refused
          ? { status: "retrying" }
          : startOver
            ? { ...fromTheStart, status: "queued", restarts: rec.restarts + 1 }
            : { ...fromTheStart, status: "failed", restarts: 0, error: err.message },
      ).catch(() => {});
      return refused;
    } finally {
      active = null;
    }
  };

  const pause = () =>
    new Promise<void>((resolve) => {
      const ms = Math.min(maxBackoffMs, baseBackoffMs * 2 ** misses++) * (0.75 + Math.random() * 0.5);
      const timer = setTimeout(resolve, ms);
      endPause = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  /** One tab sends at a time: two would send every file twice. */
  const alone = async (name: string, work: () => Promise<void>) => {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    await (locks ? locks.request(`${UPLOAD_QUEUE_DB} ${name}`, { signal: closing.signal }, work) : work());
  };

  /** Send what waits, now: called for a new file, a retry, the signal back, the page looked at. */
  const kick = async () => {
    again = true;
    misses = 0;
    endPause();
    if (running) return;
    running = true;
    try {
      while (again && !closed()) {
        again = false;
        const mine = namespace;
        await alone(mine, async () => {
          for (const scope of scopes) await tell(scope);
          while (!closed() && mine === namespace) {
            const next = (await store.list(mine)).find((r) => r.status !== "failed");
            if (!next) return;
            if (!(await send(next))) await pause();
          }
        });
      }
    } catch {
      // Closed while another tab was sending, or the device's storage failed: the next kick tries again.
    } finally {
      running = false;
    }
  };

  const onOnline = () => void kick();
  const onVisible = () => {
    if (document.visibilityState === "visible") void kick();
  };
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);

  const drop = async (rec: StoredUpload) => {
    if (active?.id === rec.id) active.parts.abort();
    previews.delete(rec.id);
    await store.remove(rec.id);
  };

  void (async () => {
    for (const r of await store.list(namespace)) if (r.status === "failed" && Date.now() - r.createdAt > KEEP_FAILED_MS) await drop(r);
  })()
    .catch(() => {})
    .then(kick);

  return {
    async list(scope) {
      scopes.add(scope);
      return (await inScope(scope)).map(publicItem);
    },
    async enqueue({ scope, file, commitStep, commitConfig, meta }) {
      const bytes = fromBase64(file.bytes);
      // Two added in one millisecond keep their order.
      lastAdded = Math.max(Date.now(), lastAdded + 1);
      const rec: StoredUpload = {
        id: crypto.randomUUID?.() ?? `${lastAdded}-${Math.random().toString(36).slice(2)}`,
        namespace,
        scope,
        name: file.name,
        mediaType: file.mediaType,
        size: bytes.byteLength,
        commitStep,
        commitConfig,
        ...(meta ? { meta } : {}),
        uploadedBytes: 0,
        restarts: 0,
        status: "queued",
        createdAt: lastAdded,
      };
      await store.add(rec, bytes);
      scopes.add(scope);
      await tell(scope);
      void kick();
      return publicItem(rec);
    },
    async remove(scope, id) {
      const rec = (await inScope(scope)).find((r) => r.id === id);
      if (!rec) return false;
      await drop(rec);
      await tell(scope);
      return true;
    },
    async clear(scope) {
      const all = await inScope(scope);
      for (const rec of all) await drop(rec);
      await tell(scope);
      return all.length;
    },
    async retry(scope, id) {
      for (const r of await inScope(scope)) {
        if (r.status === "failed" && (!id || r.id === id)) await store.patch(r.id, { status: "queued", error: undefined });
      }
      await tell(scope);
      void kick();
    },
    async preview(scope, id) {
      const had = previews.get(id);
      if (had) return had;
      const rec = (await inScope(scope)).find((r) => r.id === id);
      const bytes = rec && (await store.bytes(id));
      const url = bytes ? await thumbnail(bytes, rec.mediaType) : null;
      if (url) previews.set(id, url);
      return url;
    },
    setActor(actor) {
      if (namespaceOf(actor) === namespace) return;
      namespace = namespaceOf(actor);
      active?.parts.abort();
      void kick();
    },
    close() {
      closing.abort();
      active?.parts.abort();
      endPause();
      if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
    },
  };
}
