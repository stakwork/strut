import { teardownDom, useActEnvironment } from "../test-dom.js";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";

useActEnvironment();
import {
  UPLOAD_QUEUE_CAPABILITY,
  UPLOAD_QUEUE_CHANGED_METHOD,
  UPLOAD_QUEUE_CLEAR_METHOD,
  UPLOAD_QUEUE_ENQUEUE_METHOD,
  UPLOAD_QUEUE_LIST_METHOD,
  UPLOAD_QUEUE_PREVIEW_METHOD,
  UPLOAD_QUEUE_REMOVE_METHOD,
  UPLOAD_QUEUE_RETRY_METHOD,
  UPLOAD_REF,
  parseEnqueueParams,
  parseItemParams,
  parseRetryParams,
  parseScopeParams,
  resolveCommitConfig,
  uploadQueueCapabilityOf,
  type QueuedUpload,
  type UploadQueueChangedNotification,
} from "./protocol.js";
import { createBridgeUploadQueue, NO_UPLOAD_QUEUE, type UploadQueueBridgeApp } from "./client.js";
import { StrutProvider } from "../provider.js";
import { useUploadQueue, type UseUploadQueue } from "../upload-queue-hooks.js";
import type { StrutClient } from "../client.js";

describe("@strut/kit/upload-queue protocol", () => {
  it("parses capability and request params", () => {
    assert.deepEqual(uploadQueueCapabilityOf({ experimental: { [UPLOAD_QUEUE_CAPABILITY]: { v: 1 } } }), { v: 1 });
    assert.equal(uploadQueueCapabilityOf({}), undefined);
    assert.equal(uploadQueueCapabilityOf({ experimental: { [UPLOAD_QUEUE_CAPABILITY]: { v: 2 } } }), undefined);

    assert.deepEqual(parseScopeParams({ scope: " lease-1 " }), { ok: true, params: { scope: "lease-1" } });
    assert.equal(parseScopeParams({ scope: "" }).ok, false);

    assert.deepEqual(parseItemParams({ scope: "s", id: "i" }), { ok: true, params: { scope: "s", id: "i" } });
    assert.equal(parseItemParams({ scope: "s" }).ok, false);

    assert.deepEqual(parseRetryParams({ scope: "s" }), { ok: true, params: { scope: "s" } });
    assert.deepEqual(parseRetryParams({ scope: "s", id: "i" }), { ok: true, params: { scope: "s", id: "i" } });
    assert.equal(parseRetryParams({ scope: "s", id: "" }).ok, false);

    const enq = parseEnqueueParams({
      scope: "lease-1",
      commitStep: "stakwork/stakwork/save",
      commitConfig: { lease: "lease-1", files: [{ ...UPLOAD_REF, at: 0 }] },
      file: { name: "page-1.jpg", mediaType: "image/jpeg", bytes: "AQID" },
      meta: { at: 0, after: "prev.jpg" },
    });
    assert.equal(enq.ok, true);
    if (enq.ok) {
      assert.equal(enq.params.scope, "lease-1");
      assert.equal(enq.params.file.name, "page-1.jpg");
      assert.deepEqual(enq.params.meta, { at: 0, after: "prev.jpg" });
    }
    assert.equal(parseEnqueueParams({ scope: "s" }).ok, false);
  });

  it("resolveCommitConfig replaces $upload sentinels in arrays, nested objects, or falls back to file", () => {
    const ref = { name: "p1.jpg", mediaType: "image/jpeg", upload: "up-123" };
    assert.deepEqual(
      resolveCommitConfig({ lease: "L1", files: [{ ...UPLOAD_REF, at: 2 }] }, ref),
      { lease: "L1", files: [{ at: 2, name: "p1.jpg", mediaType: "image/jpeg", upload: "up-123" }] },
    );
    assert.deepEqual(
      resolveCommitConfig({ job: "j1", ...UPLOAD_REF }, ref),
      { job: "j1", name: "p1.jpg", mediaType: "image/jpeg", upload: "up-123" },
    );
    assert.deepEqual(
      resolveCommitConfig({ lease: "L1" }, ref),
      { lease: "L1", file: { name: "p1.jpg", mediaType: "image/jpeg", upload: "up-123" } },
    );
  });
});

describe("@strut/kit/upload-queue client and useUploadQueue hook", () => {
  after(teardownDom);
  function makeMockBridge(enabled = true) {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let notifyHandler: ((params: unknown) => void) | undefined;
    const items: QueuedUpload[] = [];
    const app: UploadQueueBridgeApp = {
      getHostCapabilities: () => (enabled ? { experimental: { [UPLOAD_QUEUE_CAPABILITY]: { v: 1 } } } : {}),
      async request(req) {
        calls.push(req);
        if (req.method === UPLOAD_QUEUE_LIST_METHOD) return { items: [...items] };
        if (req.method === UPLOAD_QUEUE_ENQUEUE_METHOD) {
          const file = req.params?.["file"] as { name: string; mediaType: string; bytes: string };
          const item: QueuedUpload = {
            id: `id-${items.length + 1}`,
            scope: String(req.params?.["scope"]),
            name: file.name,
            mediaType: file.mediaType,
            size: atob(file.bytes).length,
            uploadedBytes: 0,
            status: "queued",
            createdAt: Date.now(),
          };
          items.push(item);
          return { item };
        }
        if (req.method === UPLOAD_QUEUE_REMOVE_METHOD) {
          const idx = items.findIndex((x) => x.id === req.params?.["id"]);
          if (idx >= 0) items.splice(idx, 1);
          return { removed: idx >= 0 };
        }
        if (req.method === UPLOAD_QUEUE_CLEAR_METHOD) {
          const n = items.length;
          items.length = 0;
          return { removed: n };
        }
        if (req.method === UPLOAD_QUEUE_RETRY_METHOD) return { ok: true };
        if (req.method === UPLOAD_QUEUE_PREVIEW_METHOD) return { dataUrl: "data:image/jpeg;base64,AA==" };
        throw new Error(`unexpected method ${req.method}`);
      },
      setNotificationHandler(method, _schemas, handler) {
        if (method === UPLOAD_QUEUE_CHANGED_METHOD) notifyHandler = handler;
      },
    };
    return {
      app,
      calls,
      items,
      emit: (n: UploadQueueChangedNotification) => notifyHandler?.(n),
    };
  }

  it("client sends bridge requests and delivers changed notifications per scope", async () => {
    const mock = makeMockBridge(true);
    const client = createBridgeUploadQueue(mock.app);
    assert.equal(client.available(), true);

    const seen: UploadQueueChangedNotification[] = [];
    const unsub = client.subscribe("lease-1", (e) => seen.push(e));

    const item = await client.enqueue("lease-1", {
      file: new Blob(["hello"], { type: "text/plain" }),
      name: "hello.txt",
      commitStep: "stakwork/stakwork/save",
      commitConfig: { lease: "lease-1", files: [UPLOAD_REF] },
    });
    assert.equal(item.name, "hello.txt");
    assert.equal(item.size, 5);
    assert.equal((await client.list("lease-1")).length, 1);
    assert.equal(await client.preview("lease-1", item.id), "data:image/jpeg;base64,AA==");

    mock.emit({ scope: "other", items: [] });
    mock.emit({ scope: "lease-1", items: [item] });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.items[0]!.id, item.id);

    await client.retry("lease-1", item.id);
    assert.equal(await client.remove("lease-1", item.id), true);
    assert.equal(await client.clear("lease-1"), 0);
    unsub();

    assert.equal(NO_UPLOAD_QUEUE.available(), false);
    assert.deepEqual(await NO_UPLOAD_QUEUE.list("lease-1"), []);
  });

  it("useUploadQueue tracks items, pendingCount, trouble, and fires onSaved", async () => {
    const mock = makeMockBridge(true);
    const uqClient = createBridgeUploadQueue(mock.app);
    const strutClient = { run: async () => ({}) } as unknown as StrutClient;
    const saved: unknown[] = [];
    let latest!: UseUploadQueue;

    function Probe() {
      latest = useUploadQueue("lease-1", { onSaved: (c) => saved.push(c) });
      return null;
    }

    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(StrutProvider, { client: strutClient, uploadQueue: uqClient }, createElement(Probe)));
    });

    assert.equal(latest.available, true);
    assert.equal(latest.pendingCount, 0);
    assert.equal(latest.trouble, null);

    const retryingItem: QueuedUpload = {
      id: "u1",
      scope: "lease-1",
      name: "page1.jpg",
      mediaType: "image/jpeg",
      size: 1024,
      uploadedBytes: 512,
      status: "retrying",
      createdAt: 1,
    };
    await act(async () => {
      mock.emit({ scope: "lease-1", items: [retryingItem] });
    });
    assert.equal(latest.pendingCount, 1);
    assert.equal(latest.trouble, null, "a file waiting for a connection goes by itself");
    await act(async () => {
      mock.emit({ scope: "lease-1", items: [{ ...retryingItem, status: "failed", error: "lease_closed: that task is no longer open" }] });
    });
    assert.equal(latest.trouble, "lease_closed: that task is no longer open");

    await act(async () => {
      mock.emit({
        scope: "lease-1",
        items: [],
        completed: { id: "u1", scope: "lease-1", name: "page1.jpg", result: { saved: true } },
      });
    });
    assert.equal(latest.pendingCount, 0);
    assert.equal(latest.trouble, null);
    assert.equal(saved.length, 1);

    await act(async () => {
      root.unmount();
    });
  });
});
