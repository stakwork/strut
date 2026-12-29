// ── The host's persistent upload queue ──────────────────────────────────────
// An app's frame is a sandboxed document with an opaque origin (`srcdoc`
// without `allow-same-origin`), so it cannot access IndexedDB directly. The
// outer Strut host shell owns an IndexedDB queue (`strut-upload-queue`) scoped
// by `(origin, app, actor, scope)`, persists every enqueued file, uploads it
// in repeatable chunks via `app/upload` with backoff + auto-resume, commits it
// via `commitStep`, and deletes the local copy immediately once the server
// confirms it. No React, no DOM, no dependency.

/** What a host puts in `ui/initialize`'s `hostCapabilities.experimental`
 *  when it provides the persistent upload queue. */
export const UPLOAD_QUEUE_CAPABILITY = "strut/upload-queue";

/** Page → host requests. */
export const UPLOAD_QUEUE_LIST_METHOD = "strut/upload-queue/list";
export const UPLOAD_QUEUE_ENQUEUE_METHOD = "strut/upload-queue/enqueue";
export const UPLOAD_QUEUE_REMOVE_METHOD = "strut/upload-queue/remove";
export const UPLOAD_QUEUE_CLEAR_METHOD = "strut/upload-queue/clear";
export const UPLOAD_QUEUE_RETRY_METHOD = "strut/upload-queue/retry";
export const UPLOAD_QUEUE_PREVIEW_METHOD = "strut/upload-queue/preview";

/** Host → page notification pushed whenever a scope's items or saved result update. */
export const UPLOAD_QUEUE_CHANGED_METHOD = "strut/upload-queue/changed";

/** Placeholder object in `commitConfig` that the host replaces with
 *  `{ name, mediaType, upload }` (preserving any sibling fields like `at`,
 *  `remove`, `after`) once all chunks finish uploading. */
export const UPLOAD_REF = { $upload: true } as const;

export interface UploadQueueCapability {
  v: 1;
}

/** A StandardSchemaV1 that takes any value: the SDK wants one for custom methods. */
export const UPLOAD_QUEUE_PASS_THROUGH = {
  "~standard": { version: 1 as const, vendor: "strut", validate: (value: unknown) => ({ value }) },
};

/** Whether the host offers the persistent upload queue. */
export function uploadQueueCapabilityOf(hostCapabilities: unknown): UploadQueueCapability | undefined {
  const c = (hostCapabilities as { experimental?: Record<string, unknown> } | undefined)?.experimental?.[UPLOAD_QUEUE_CAPABILITY];
  return typeof c === "object" && c !== null && (c as { v?: unknown }).v === 1 ? (c as UploadQueueCapability) : undefined;
}

/** `retrying`: nothing answered, so it is tried again by itself for as long as
 *  it takes. `failed`: the server refused it (`error` says why); it waits for
 *  the person to retry or remove it, and the files after it go on. */
export type UploadStatus = "queued" | "uploading" | "retrying" | "failed";

/** Optional placement / task metadata carried alongside a queued upload so
 *  the app can render pending items in position (e.g. page index, replacement). */
export interface QueuedUploadMeta {
  at?: number;
  remove?: string;
  after?: string;
  done?: string[];
  answer?: Record<string, unknown>;
}

/** One pending item in the persistent upload queue, as seen by the app page. */
export interface QueuedUpload {
  id: string;
  scope: string;
  name: string;
  mediaType: string;
  size: number;
  uploadedBytes: number;
  status: UploadStatus;
  error?: string;
  meta?: QueuedUploadMeta;
  createdAt: number;
}

/** Sent on `strut/upload-queue/changed` when an item finishes committing on
 *  the server and has been deleted from local IndexedDB storage. */
export interface UploadQueueCompleted {
  id: string;
  scope: string;
  name: string;
  meta?: QueuedUploadMeta;
  result: unknown;
}

/** Notification payload pushed from host to iframe (`strut/upload-queue/changed`). */
export interface UploadQueueChangedNotification {
  scope: string;
  items: QueuedUpload[];
  completed?: UploadQueueCompleted;
}

/** Wire payload for `strut/upload-queue/enqueue`. `file.bytes` is base64. */
export interface UploadQueueEnqueueParams {
  scope: string;
  commitStep: string;
  commitConfig: Record<string, unknown>;
  file: {
    name: string;
    mediaType: string;
    bytes: string;
  };
  meta?: QueuedUploadMeta;
}

export type ParseResult<T> = { ok: true; params: T } | { ok: false; error: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

function parseMeta(raw: unknown): QueuedUploadMeta | undefined {
  if (!isRecord(raw)) return undefined;
  const meta: QueuedUploadMeta = {};
  if (typeof raw["at"] === "number" && Number.isFinite(raw["at"])) meta.at = raw["at"];
  if (typeof raw["remove"] === "string") meta.remove = raw["remove"];
  if (typeof raw["after"] === "string") meta.after = raw["after"];
  if (Array.isArray(raw["done"]) && raw["done"].every((x) => typeof x === "string")) meta.done = raw["done"] as string[];
  if (isRecord(raw["answer"])) meta.answer = raw["answer"];
  return Object.keys(meta).length ? meta : undefined;
}

export function parseScopeParams(raw: unknown): ParseResult<{ scope: string }> {
  if (!isRecord(raw) || !nonEmpty(raw["scope"])) return { ok: false, error: "scope (non-empty string) is required" };
  return { ok: true, params: { scope: raw["scope"].trim() } };
}

export function parseItemParams(raw: unknown): ParseResult<{ scope: string; id: string }> {
  if (!isRecord(raw) || !nonEmpty(raw["scope"])) return { ok: false, error: "scope (non-empty string) is required" };
  if (!nonEmpty(raw["id"])) return { ok: false, error: "id (non-empty string) is required" };
  return { ok: true, params: { scope: raw["scope"].trim(), id: raw["id"].trim() } };
}

export function parseRetryParams(raw: unknown): ParseResult<{ scope: string; id?: string }> {
  if (!isRecord(raw) || !nonEmpty(raw["scope"])) return { ok: false, error: "scope (non-empty string) is required" };
  const id = raw["id"];
  if (id !== undefined && !nonEmpty(id)) return { ok: false, error: "id must be a non-empty string when provided" };
  return { ok: true, params: { scope: raw["scope"].trim(), ...(typeof id === "string" ? { id: id.trim() } : {}) } };
}

export function parseEnqueueParams(raw: unknown): ParseResult<UploadQueueEnqueueParams> {
  if (!isRecord(raw)) return { ok: false, error: "enqueue params must be an object" };
  if (!nonEmpty(raw["scope"])) return { ok: false, error: "scope (non-empty string) is required" };
  if (!nonEmpty(raw["commitStep"])) return { ok: false, error: "commitStep (non-empty string) is required" };
  if (!isRecord(raw["commitConfig"])) return { ok: false, error: "commitConfig (object) is required" };
  const file = raw["file"];
  if (!isRecord(file) || !nonEmpty(file["name"]) || typeof file["bytes"] !== "string") {
    return { ok: false, error: "file ({ name, mediaType, bytes }) is required" };
  }
  const mediaType = nonEmpty(file["mediaType"]) ? file["mediaType"].trim() : "application/octet-stream";
  const meta = parseMeta(raw["meta"]);
  return {
    ok: true,
    params: {
      scope: raw["scope"].trim(),
      commitStep: raw["commitStep"].trim(),
      commitConfig: raw["commitConfig"],
      file: { name: file["name"].trim(), mediaType, bytes: file["bytes"] },
      ...(meta ? { meta } : {}),
    },
  };
}

/** Replace every `{ $upload: true, ...rest }` sentinel in `commitConfig` with
 *  `{ name, mediaType, upload, ...rest }`. If no sentinel appears anywhere in
 *  `commitConfig`, attaches `file: { name, mediaType, upload }` at the root. */
export function resolveCommitConfig(
  commitConfig: Record<string, unknown>,
  ref: { name: string; mediaType: string; upload: string },
): Record<string, unknown> {
  let replaced = false;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!isRecord(v)) return v;
    if (v["$upload"] === true) {
      replaced = true;
      const { $upload: _, ...rest } = v;
      return { ...rest, name: ref.name, mediaType: ref.mediaType, upload: ref.upload };
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = walk(val);
    return out;
  };
  const resolved = walk(commitConfig) as Record<string, unknown>;
  return replaced ? resolved : { ...resolved, file: { name: ref.name, mediaType: ref.mediaType, upload: ref.upload } };
}
