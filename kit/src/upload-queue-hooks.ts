/** `useUploadQueue` (./upload-queue): React hook over the outer Strut host
 *  shell's persistent IndexedDB upload queue (`strut/upload-queue/*`). Keeps
 *  pending items live via `strut/upload-queue/changed` notifications without
 *  polling, survives page reloads, and fires `onSaved` when an item finishes
 *  committing on the server. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStrutUploadQueue } from "./provider.js";
import type { EnqueueUploadInput } from "./upload-queue/client.js";
import type { QueuedUpload, UploadQueueCompleted } from "./upload-queue/protocol.js";

export interface UseUploadQueueOptions {
  /** Called immediately when a queued upload finishes committing on the server
   *  and is removed from local storage. Use to refresh server-backed lists. */
  onSaved?: (completed: UploadQueueCompleted) => void;
}

export interface UseUploadQueue {
  /** Whether the host offers the persistent upload queue capability. */
  available: boolean;
  /** Pending uploads in this scope (FIFO order). Completed items are removed immediately. */
  items: QueuedUpload[];
  /** Number of pending uploads (`items.length`). */
  pendingCount: number;
  /** Error message of the first retrying/failed upload, or null when healthy. */
  trouble: string | null;
  /** Persist a file to IndexedDB and start background chunked upload + commit. */
  enqueue(input: EnqueueUploadInput): Promise<QueuedUpload>;
  /** Cancel an in-flight upload (if active) and delete the item from IndexedDB. */
  remove(id: string): Promise<boolean>;
  /** Cancel and delete all queued uploads in this scope. */
  clear(): Promise<number>;
  /** Retry a failed/retrying item, or all items in this scope when `id` is omitted. */
  retry(id?: string): Promise<void>;
  /** Fetch a downscaled local preview data URL for a queued item (works after reload). */
  preview(id: string): Promise<string | null>;
}

export function useUploadQueue(scope: string | undefined, opts: UseUploadQueueOptions = {}): UseUploadQueue {
  const client = useStrutUploadQueue();
  const available = client.available();
  const [items, setItems] = useState<QueuedUpload[]>([]);
  const onSavedRef = useRef(opts.onSaved);
  onSavedRef.current = opts.onSaved;

  useEffect(() => {
    if (!available || !scope) {
      setItems([]);
      return;
    }
    let alive = true;
    const unsub = client.subscribe(scope, (event) => {
      if (!alive) return;
      setItems(event.items);
      if (event.completed) onSavedRef.current?.(event.completed);
    });
    void client
      .list(scope)
      .then((list) => {
        if (alive) setItems(list);
      })
      .catch(() => {
        // Host unavailable or disconnected; keep current list.
      });
    return () => {
      alive = false;
      unsub();
    };
  }, [client, available, scope]);

  const enqueue = useCallback(
    async (input: EnqueueUploadInput): Promise<QueuedUpload> => {
      if (!scope) throw new Error("useUploadQueue: scope is required to enqueue");
      return client.enqueue(scope, input);
    },
    [client, scope],
  );

  const remove = useCallback(
    async (id: string): Promise<boolean> => {
      if (!scope) return false;
      return client.remove(scope, id);
    },
    [client, scope],
  );

  const clear = useCallback(async (): Promise<number> => {
    if (!scope) return 0;
    return client.clear(scope);
  }, [client, scope]);

  const retry = useCallback(
    async (id?: string): Promise<void> => {
      if (!scope) return;
      await client.retry(scope, id);
    },
    [client, scope],
  );

  const preview = useCallback(
    async (id: string): Promise<string | null> => {
      if (!scope) return null;
      return client.preview(scope, id);
    },
    [client, scope],
  );

  const trouble = useMemo(() => {
    const bad = items.find((item) => item.status === "failed" || item.status === "retrying");
    if (!bad) return null;
    return bad.error || "Upload paused — retrying when online";
  }, [items]);

  return {
    available,
    items,
    pendingCount: items.length,
    trouble,
    enqueue,
    remove,
    clear,
    retry,
    preview,
  };
}
