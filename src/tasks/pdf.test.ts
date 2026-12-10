import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import sharp from "sharp";
import { readZip } from "../steps/lib/docx/_zip.js";
import { imagesToPdf, taskPdfFilename } from "./pdf.js";
import { createTasks, memoryTaskStores } from "./tasks.js";
import { taskRoutes } from "./routes.js";

async function makePng(width: number, height: number, color: { r: number; g: number; b: number }): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();
}

async function makeJpeg(width: number, height: number, color: { r: number; g: number; b: number }): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).jpeg().toBuffer();
}

/** Extract `/Width W /Height H` pairs from PDF image XObjects in document order. */
function pdfImageDimensions(pdf: Buffer): Array<[number, number]> {
  const text = pdf.toString("latin1");
  const out: Array<[number, number]> = [];
  const re = /\/Subtype \/Image \/Width (\d+) \/Height (\d+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push([Number(m[1]), Number(m[2])]);
  }
  return out;
}

describe("task photo PDF builder", () => {
  it("builds a valid multi-page PDF preserving photo sequence order", async () => {
    const img1 = await makePng(120, 80, { r: 220, g: 40, b: 40 });
    const img2 = await makeJpeg(200, 300, { r: 40, g: 180, b: 60 });
    const img3 = await makePng(160, 160, { r: 40, g: 80, b: 220 });

    const pdf = await imagesToPdf([img1, img2, img3]);
    const text = pdf.toString("latin1");
    assert.ok(text.startsWith("%PDF-1.4\n"), "starts with PDF 1.4 header");
    assert.ok(text.includes("/Type /Pages /Kids ["), "has Pages dictionary");
    assert.ok(text.includes("/Count 3"), "has 3 pages");
    assert.ok(text.includes("xref\n") && text.endsWith("%%EOF\n"), "has xref and EOF");
    assert.deepEqual(pdfImageDimensions(pdf), [
      [120, 80],
      [200, 300],
      [160, 160],
    ]);
  });

  it("rejects an empty image list", async () => {
    await assert.rejects(() => imagesToPdf([]), /at least one image/);
  });

  it("generates unique sanitized PDF filenames", () => {
    const used = new Set<string>();
    const a = taskPdfFilename({ id: "task-aaa", type: "book-scan", show: { title: "Chapter 1 / Intro" } }, used);
    const b = taskPdfFilename({ id: "task-aaa", type: "book-scan", show: { title: "Chapter 1 / Intro" } }, used);
    assert.equal(a, "Chapter-1-Intro-task-aaa.pdf");
    assert.equal(b, "Chapter-1-Intro-task-aaa-2.pdf");
  });
});

describe("task photo PDF & ZIP HTTP routes", () => {
  async function setup() {
    const files = new Map<string, Uint8Array>();
    const svc = createTasks({
      open: async () => memoryTaskStores(),
      principal: "admin",
      saveAttachments: async (t, list) =>
        list.map((f, i) => {
          const path = `tasks/${t.id}/${i + 1}-${f.name}`;
          files.set(`${t.runId}:${path}`, f.bytes);
          return { path, name: f.name, mediaType: f.mediaType, bytes: f.bytes.byteLength };
        }),
      bytes: async (t, path) => files.get(`${t.runId}:${path}`) ?? null,
    });

    const app = new Hono();
    let admin = true;
    taskRoutes(app, {
      isFull: async () => admin,
      actorOf: async () => (admin ? "admin" : "member"),
      tasks: svc.capability,
    });

    await svc.capability.setType(
      "book-scan",
      {
        app: "strut/tasks",
        answer: { type: "object", properties: {} },
        open: true,
        attachments: { max: 10, min: 0, types: ["image/*"] },
      },
      "admin",
    );

    const submitTask = async (runId: string, title: string, imgs: Array<{ name: string; bytes: Buffer; mediaType: string }>) => {
      const { task } = await svc.human.ensure({
        workflow: "scan",
        runId,
        path: "scan/human",
        type: "book-scan",
        show: { title },
      });
      const taken = await svc.worker.next("ada", { type: "book-scan", app: "strut/tasks" });
      assert.ok(taken && "lease" in taken && taken.lease, "worker received a lease");
      await svc.worker.submit("ada", {
        lease: taken.lease,
        answer: {},
        app: "strut/tasks",
        attachments: imgs.map((im) => ({ name: im.name, mediaType: im.mediaType, data: im.bytes.toString("base64") })),
      });
      return task.id;
    };

    const p1 = await makePng(100, 140, { r: 200, g: 50, b: 50 });
    const p2 = await makeJpeg(150, 200, { r: 50, g: 200, b: 50 });
    const p3 = await makePng(180, 120, { r: 50, g: 50, b: 200 });

    const t1 = await submitTask("run-1", "First Book", [
      { name: "page-1.png", bytes: p1, mediaType: "image/png" },
      { name: "page-2.jpg", bytes: p2, mediaType: "image/jpeg" },
    ]);
    const t2 = await submitTask("run-2", "Second Book", [{ name: "cover.png", bytes: p3, mediaType: "image/png" }]);
    const tNoPhotos = await submitTask("run-3", "Empty Book", []);

    return { app, svc, t1, t2, tNoPhotos, setAdmin: (v: boolean) => (admin = v) };
  }

  it("GET /tasks/:id/pdf returns a single PDF with photos in sequence order", async () => {
    const { app, svc, t1, tNoPhotos, setAdmin } = await setup();
    try {
      const res = await app.request(`/tasks/${t1}/pdf`);
      assert.equal(res.status, 200, await res.clone().text());
      assert.equal(res.headers.get("content-type"), "application/pdf");
      assert.match(res.headers.get("content-disposition") ?? "", /^attachment; filename="First-Book-.*\.pdf"$/);
      const pdf = Buffer.from(await res.arrayBuffer());
      assert.deepEqual(pdfImageDimensions(pdf), [
        [100, 140],
        [150, 200],
      ]);

      // Task with no photos -> 404
      const emptyRes = await app.request(`/tasks/${tNoPhotos}/pdf`);
      assert.equal(emptyRes.status, 404);

      // Non-admin -> 403
      setAdmin(false);
      const denied = await app.request(`/tasks/${t1}/pdf`);
      assert.equal(denied.status, 403);
    } finally {
      await svc.close();
    }
  });

  it("POST /tasks/pdf returns a ZIP with one PDF per selected task", async () => {
    const { app, svc, t1, t2, tNoPhotos } = await setup();
    try {
      const res = await app.request("/tasks/pdf", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tasks: [t1, t2, tNoPhotos] }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/zip");
      assert.equal(res.headers.get("x-strut-task-count"), "2");
      const zip = Buffer.from(await res.arrayBuffer());
      const entries = readZip(zip);
      assert.equal(entries.length, 2);
      assert.match(entries[0]!.name, /^First-Book-.*\.pdf$/);
      assert.match(entries[1]!.name, /^Second-Book-.*\.pdf$/);
      assert.deepEqual(pdfImageDimensions(entries[0]!.data), [
        [100, 140],
        [150, 200],
      ]);
      assert.deepEqual(pdfImageDimensions(entries[1]!.data), [[180, 120]]);
    } finally {
      await svc.close();
    }
  });

  it("GET /tasks/types/:name/pdf returns a ZIP of all completed tasks for that type", async () => {
    const { app, svc } = await setup();
    try {
      const res = await app.request("/tasks/types/book-scan/pdf");
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/zip");
      assert.match(res.headers.get("content-disposition") ?? "", /^attachment; filename="book-scan-pdfs\.zip"$/);
      const entries = readZip(Buffer.from(await res.arrayBuffer()));
      assert.equal(entries.length, 2);
      assert.deepEqual(pdfImageDimensions(entries[0]!.data), [
        [100, 140],
        [150, 200],
      ]);
      assert.deepEqual(pdfImageDimensions(entries[1]!.data), [[180, 120]]);
    } finally {
      await svc.close();
    }
  });

  it("POST /tasks/pdf/prepare returns base64 PDF or ZIP for staff/task-pdf", async () => {
    const { app, svc, t1 } = await setup();
    try {
      const res = await app.request("/tasks/pdf/prepare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: t1 }),
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as { filename: string; mediaType: string; bytes: number; taskCount: number; base64: string; next?: number };
      assert.equal(json.mediaType, "application/pdf");
      assert.equal(json.taskCount, 1);
      assert.equal(json.next, undefined);
      const pdf = Buffer.from(json.base64, "base64");
      assert.equal(pdf.length, json.bytes);
      assert.deepEqual(pdfImageDimensions(pdf), [
        [100, 140],
        [150, 200],
      ]);
    } finally {
      await svc.close();
    }
  });
});
