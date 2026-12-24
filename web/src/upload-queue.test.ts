import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { UPLOAD_REF, type UploadQueueChangedNotification } from "../../kit/src/upload-queue/protocol";
import { createHostUploadQueue, createMemoryUploadQueueStore } from "./upload-queue";
import { appendUploadPart, parseAttachments } from "../../src/ai/attachments";
import { uploadsNamed, withUploads } from "../../src/apps/peer-pages";

const b64 = (s: string) => Buffer.from(s).toString("base64");

function waitFor(fn: () => boolean, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (fn()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error("timed out waiting for condition"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

describe("outer host persistent upload queue (web/src/upload-queue.ts)", () => {
  it("chunks via app/upload, commits with resolved UPLOAD_REF, and deletes local Blob immediately on save", async () => {
    const store = createMemoryUploadQueueStore();
    const events: UploadQueueChangedNotification[] = [];
    const committed: Array<{ type: string; config: Record<string, unknown>; text: string }> = [];

    const q = createHostUploadQueue({
      origin: "https://box.example",
      app: "book-scanner-v2",
      actor: "worker-1",
      store,
      chunkBytes: 4,
      listenWindow: false,
      async stepRun(type, config) {
        if (type === "app/upload") {
          return appendUploadPart(
            config["upload"] as string | undefined,
            config["at"] as number,
            Buffer.from(config["data"] as string, "base64"),
          );
        }
        const files = config["files"] as Array<{ name: string; mediaType?: string; upload: string }>;
        const [decoded] = parseAttachments(files);
        committed.push({ type, config, text: decoded!.bytes.toString() });
        return { kept: [decoded!.name] };
      },
      onChanged: (e) => events.push(e),
    });

    try {
      const item = await q.enqueue({
        scope: "lease-1",
        commitStep: "stakwork/stakwork/save",
        commitConfig: { lease: "lease-1", files: [{ ...UPLOAD_REF, at: 0 }] },
        file: { name: "page-01.txt", mediaType: "text/plain", bytes: b64("abcdefghij") },
        meta: { at: 0 },
      });
      assert.equal(item.size, 10);

      await waitFor(() => events.some((e) => e.completed?.id === item.id));

      assert.equal(committed.length, 1);
      assert.equal(committed[0]!.type, "stakwork/stakwork/save");
      assert.equal(committed[0]!.text, "abcdefghij");
      // Immediate local cleanup: Blob record is gone from store after commit confirms.
      assert.equal(await store.get(item.id), undefined);
      assert.deepEqual(await q.list("lease-1"), []);
    } finally {
      q.close();
    }
  });

  it("handles idempotent chunk retries when a chunk response is lost on a flaky network", async () => {
    const store = createMemoryUploadQueueStore();
    const events: UploadQueueChangedNotification[] = [];
    let droppedOnce = false;
    let savedText = "";

    const q = createHostUploadQueue({
      origin: "https://box.example",
      app: "book-scanner-v2",
      actor: "worker-1",
      store,
      chunkBytes: 5,
      baseBackoffMs: 10,
      maxBackoffMs: 20,
      listenWindow: false,
      async stepRun(type, config) {
        if (type === "app/upload") {
          const out = await appendUploadPart(
            config["upload"] as string | undefined,
            config["at"] as number,
            Buffer.from(config["data"] as string, "base64"),
          );
          // Simulate network dropping the response AFTER the server already wrote chunk 2!
          if (!droppedOnce && (config["at"] as number) === 5) {
            droppedOnce = true;
            throw new Error("TypeError: Failed to fetch");
          }
          return out;
        }
        const [decoded] = parseAttachments(config["files"] as unknown[]);
        savedText = decoded!.bytes.toString();
        return { ok: true };
      },
      onChanged: (e) => events.push(e),
    });

    try {
      const item = await q.enqueue({
        scope: "lease-1",
        commitStep: "stakwork/stakwork/save",
        commitConfig: { lease: "lease-1", files: [UPLOAD_REF] },
        file: { name: "retry.txt", mediaType: "text/plain", bytes: b64("0123456789") },
      });

      await waitFor(() => events.some((e) => e.completed?.id === item.id));
      assert.equal(droppedOnce, true);
      assert.equal(savedText, "0123456789");
      assert.equal(await store.get(item.id), undefined);
    } finally {
      q.close();
    }
  });

  it("restarts cleanly from byte 0 when server reports upload_expired:", async () => {
    const store = createMemoryUploadQueueStore();
    const events: UploadQueueChangedNotification[] = [];
    let expiredOnce = false;
    let savedText = "";

    const q = createHostUploadQueue({
      origin: "https://box.example",
      app: "book-scanner-v2",
      actor: "worker-1",
      store,
      chunkBytes: 4,
      baseBackoffMs: 10,
      listenWindow: false,
      async stepRun(type, config) {
        if (type === "app/upload") {
          if (!expiredOnce && (config["at"] as number) === 4) {
            expiredOnce = true;
            // Simulate server TTL expiring the upload mid-transfer
            return appendUploadPart("AAAAAAAAAAAAAAAAAAAAAAAA", 4, Buffer.from(config["data"] as string, "base64"));
          }
          return appendUploadPart(
            config["upload"] as string | undefined,
            config["at"] as number,
            Buffer.from(config["data"] as string, "base64"),
          );
        }
        const [decoded] = parseAttachments(config["files"] as unknown[]);
        savedText = decoded!.bytes.toString();
        return { ok: true };
      },
      onChanged: (e) => events.push(e),
    });

    try {
      const item = await q.enqueue({
        scope: "lease-1",
        commitStep: "stakwork/stakwork/save",
        commitConfig: { lease: "lease-1", files: [UPLOAD_REF] },
        file: { name: "expired.txt", mediaType: "text/plain", bytes: b64("hello-world!") },
      });

      await waitFor(() => events.some((e) => e.completed?.id === item.id));
      assert.equal(expiredOnce, true);
      assert.equal(savedText, "hello-world!");
      assert.equal(await store.get(item.id), undefined);
    } finally {
      q.close();
    }
  });

  it("persists across reload, resumes from last confirmed offset, and serves previews after reopen", async () => {
    const store = createMemoryUploadQueueStore();
    const events1: UploadQueueChangedNotification[] = [];
    let offline = false;
    let savedText = "";
    const uploadedOffsets: number[] = [];

    const stepRun = async (type: string, config: Record<string, unknown>) => {
      if (type === "app/upload") {
        const at = config["at"] as number;
        if (offline) throw new Error("offline");
        const out = await appendUploadPart(
          config["upload"] as string | undefined,
          at,
          Buffer.from(config["data"] as string, "base64"),
        );
        uploadedOffsets.push(at);
        if (out.size === 4) offline = true; // Drop signal right after first chunk!
        return out;
      }
      const [decoded] = parseAttachments(config["files"] as unknown[]);
      savedText = decoded!.bytes.toString();
      return { ok: true };
    };

    const q1 = createHostUploadQueue({
      origin: "https://box.example",
      app: "book-scanner-v2",
      actor: "worker-1",
      store,
      chunkBytes: 4,
      baseBackoffMs: 5000,
      listenWindow: false,
      stepRun,
      onChanged: (e) => events1.push(e),
    });

    const item = await q1.enqueue({
      scope: "lease-1",
      commitStep: "stakwork/stakwork/save",
      commitConfig: { lease: "lease-1", files: [UPLOAD_REF] },
      file: { name: "photo.jpg", mediaType: "image/jpeg", bytes: b64("12345678") },
    });

    await waitFor(() => events1.some((e) => e.items[0]?.status === "retrying"));
    // Simulate closing the app mid-upload while offline.
    q1.close();

    // Verify item + Blob + partial offset are still persisted in store.
    const persisted = await store.get(item.id);
    assert.ok(persisted);
    assert.equal(persisted!.uploadedBytes, 4);
    assert.ok(persisted!.uploadId);

    // Reopen app while still offline -> preview works immediately from persisted Blob!
    const events2: UploadQueueChangedNotification[] = [];
    const q2 = createHostUploadQueue({
      origin: "https://box.example",
      app: "book-scanner-v2",
      actor: "worker-1",
      store,
      chunkBytes: 4,
      baseBackoffMs: 10,
      listenWindow: false,
      stepRun,
      onChanged: (e) => events2.push(e),
    });

    try {
      const preview = await q2.preview("lease-1", item.id);
      assert.ok(preview && preview.startsWith("data:image/jpeg;base64,"));

      // Signal returns -> resumes from byte 4 (never re-sends byte 0!).
      offline = false;
      q2.resume();
      await waitFor(() => events2.some((e) => e.completed?.id === item.id));

      assert.deepEqual(uploadedOffsets, [0, 4]);
      assert.equal(savedText, "12345678");
      assert.equal(await store.get(item.id), undefined);
    } finally {
      q2.close();
    }
  });

  it("remove and clear abort in-flight uploads and delete Blobs immediately, and scopes isolate partitions", async () => {
    const store = createMemoryUploadQueueStore();
    let aborted = false;
    let inFlightStarted = false;

    const qA = createHostUploadQueue({
      origin: "https://box.example",
      app: "book-scanner-v2",
      actor: "worker-1",
      store,
      chunkBytes: 4,
      listenWindow: false,
      stepRun: (_type, _config, signal) =>
        new Promise((_resolve, reject) => {
          inFlightStarted = true;
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
      onChanged: () => {},
    });
    const qOtherActor = createHostUploadQueue({
      origin: "https://box.example",
      app: "book-scanner-v2",
      actor: "worker-2",
      store,
      listenWindow: false,
      stepRun: async () => ({}),
      onChanged: () => {},
    });

    try {
      const i1 = await qA.enqueue({
        scope: "lease-1",
        commitStep: "stakwork/stakwork/save",
        commitConfig: { lease: "lease-1", files: [UPLOAD_REF] },
        file: { name: "blurry.jpg", mediaType: "image/jpeg", bytes: b64("abcdef") },
      });
      await waitFor(() => inFlightStarted);

      // Other actor sees nothing in lease-1
      assert.deepEqual(await qOtherActor.list("lease-1"), []);

      assert.equal(await qA.remove("lease-1", i1.id), true);
      assert.equal(aborted, true);
      assert.equal(await store.get(i1.id), undefined);
      assert.deepEqual(await qA.list("lease-1"), []);

      const i2 = await qA.enqueue({
        scope: "lease-2",
        commitStep: "stakwork/stakwork/save",
        commitConfig: { lease: "lease-2", files: [UPLOAD_REF] },
        file: { name: "a.jpg", mediaType: "image/jpeg", bytes: b64("aa") },
      });
      const i3 = await qA.enqueue({
        scope: "lease-2",
        commitStep: "stakwork/stakwork/save",
        commitConfig: { lease: "lease-2", files: [UPLOAD_REF] },
        file: { name: "b.jpg", mediaType: "image/jpeg", bytes: b64("bb") },
      });
      assert.equal(await qA.clear("lease-2"), 2);
      assert.equal(await store.get(i2.id), undefined);
      assert.equal(await store.get(i3.id), undefined);
    } finally {
      qA.close();
      qOtherActor.close();
    }
  });

  it("commitConfig resolved with UPLOAD_REF is detected and rewritten by peer-pages relay", async () => {
    const store = createMemoryUploadQueueStore();
    const events: UploadQueueChangedNotification[] = [];
    let relayedConfig: Record<string, unknown> | undefined;

    const q = createHostUploadQueue({
      origin: "https://box.example",
      app: "@peer/scanner",
      actor: "worker-1",
      store,
      chunkBytes: 8,
      listenWindow: false,
      async stepRun(type, config) {
        if (type === "app/upload") {
          return appendUploadPart(
            config["upload"] as string | undefined,
            config["at"] as number,
            Buffer.from(config["data"] as string, "base64"),
          );
        }
        // Verify peer-pages.ts `uploadsNamed` finds the upload ref and `withUploads` rewrites it!
        const found = uploadsNamed(config);
        assert.equal(found.size, 1);
        const [localId] = [...found.keys()];
        relayedConfig = withUploads(config, new Map([[localId!, "remote-upload-id-00000001"]])) as Record<string, unknown>;
        parseAttachments(config["files"] as unknown[]); // clean up local temp file
        return { ok: true };
      },
      onChanged: (e) => events.push(e),
    });

    try {
      const item = await q.enqueue({
        scope: "lease-peer",
        commitStep: "stakwork/stakwork/save",
        commitConfig: { lease: "lease-peer", files: [{ ...UPLOAD_REF, at: 1 }] },
        file: { name: "scan.jpg", mediaType: "image/jpeg", bytes: b64("peer-payload") },
      });
      await waitFor(() => events.some((e) => e.completed?.id === item.id));
      assert.deepEqual(relayedConfig, {
        lease: "lease-peer",
        files: [{ at: 1, name: "scan.jpg", mediaType: "image/jpeg", upload: "remote-upload-id-00000001" }],
      });
    } finally {
      q.close();
    }
  });
});
