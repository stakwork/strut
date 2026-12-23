import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { publicRoutes } from "./public-routes.js";
import { createPublicSurface } from "./public-surface.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { fileArtifactsCapability } from "./capabilities.js";
import { fileLinks, SMALL_PX } from "./file-links.js";
import { FILE_LINK_STEP_MS, fileLinkUntil } from "./auth.js";
import { cspFor, withFileLinks, FILES_META } from "./apps/build.js";

describe("file links", () => {
  let dir: string;
  let app: Hono;
  let photo: Buffer;
  const links = fileLinks();
  const artifacts = () => fileArtifactsCapability(join(dir, "artifacts"));

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-file-links-"));
    const { default: sharp } = await import("sharp");
    // A page photo as a phone takes one: big, with noise so it does not shrink to nothing.
    const noise = Buffer.alloc(2000 * 1500 * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 2654435761) >>> 24;
    photo = await sharp(noise, { raw: { width: 2000, height: 1500, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
    // Two workers' scans: each its own run.
    await artifacts().write("run-ana", "tasks/t1/page-1.jpg", photo);
    await artifacts().write("run-ana", "tasks/t1/page-2.jpg", photo);
    await artifacts().write("run-ben", "tasks/t2/page-1.jpg", photo);
    await artifacts().write("run-ana", "notes.txt", "hello");
    app = new Hono();
    publicRoutes(app, {
      surface: createPublicSurface({ dataDir: dir, store: new MemoryRunStore() }),
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      registry: () => ({}),
      stepSources: () => ({}),
      artifacts: artifacts(),
      fileHeaders: (path) => ({ "content-type": path.endsWith(".jpg") ? "image/jpeg" : "text/plain; charset=utf-8", "content-security-policy": "sandbox" }),
      liveStatus: () => "stale",
    });
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("a worker's link opens their own page, and nothing else", async () => {
    const { url } = links.link("run-ana", "tasks/t1/page-1.jpg");
    assert.match(url, /^\/public\/files\/run-ana\/tasks\/t1\/page-1\.jpg\?u=\d+&t=/);
    const res = await app.request(url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/jpeg");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), photo);
    // Kept by the phone until the link runs out.
    const maxAge = Number(res.headers.get("cache-control")?.match(/^private, max-age=(\d+)$/)?.[1]);
    assert.ok(maxAge >= (2 * FILE_LINK_STEP_MS) / 2000 - 5 && maxAge <= (2 * FILE_LINK_STEP_MS) / 1000, `max-age ${maxAge}`);

    const token = new URL(url, "http://x").searchParams;
    const opened = (path: string) => app.request(`/public/files/${path}?u=${token.get("u")}&t=${token.get("t")}`);
    // Another worker's page, another page of the same scan, another file: its token opens none.
    assert.equal((await opened("run-ben/tasks/t2/page-1.jpg")).status, 404);
    assert.equal((await opened("run-ana/tasks/t1/page-2.jpg")).status, 404);
    assert.equal((await opened("run-ana/notes.txt")).status, 404);
    // Nor with its time pushed out, nor with no token.
    assert.equal((await app.request(`/public/files/run-ana/tasks/t1/page-1.jpg?u=${Number(token.get("u")) + 1}&t=${token.get("t")}`)).status, 404);
    assert.equal((await app.request("/public/files/run-ana/tasks/t1/page-1.jpg")).status, 404);
    // Ben's own link opens Ben's page.
    assert.equal((await app.request(links.link("run-ben", "tasks/t2/page-1.jpg").url)).status, 200);
  });

  it("a link runs out", async () => {
    const day = 24 * 3600_000;
    const handed = Date.UTC(2026, 0, 1);
    const until = fileLinkUntil(handed);
    // 48 hours at least, 96 at most, and the same link all through a 48-hour step.
    assert.ok(until * 1000 - handed >= 2 * day && until * 1000 - handed <= 4 * day);
    assert.equal(fileLinkUntil(handed + day), fileLinkUntil(handed + day - 1));
    const old = `/public/files/run-ana/tasks/t1/page-1.jpg?u=${Math.floor(Date.now() / 1000) - 1}&t=whatever`;
    assert.equal((await app.request(old)).status, 404);
  });

  it("the small size is small", async () => {
    const { url, small } = links.link("run-ana", "tasks/t1/page-1.jpg");
    assert.equal(small, `${url}&size=small`);
    const res = await app.request(small!);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/jpeg");
    const bytes = Buffer.from(await res.arrayBuffer());
    const { default: sharp } = await import("sharp");
    const meta = await sharp(bytes).metadata();
    assert.equal(Math.max(meta.width ?? 0, meta.height ?? 0), SMALL_PX);
    assert.ok(bytes.length * 10 < photo.length, `${bytes.length} bytes against the photo's ${photo.length}`);
    // A file that is no picture has no small copy.
    assert.equal(links.link("run-ana", "notes.txt").small, undefined);
  });

  it("a scan's pages by link cost the worker's address none of its requests", async () => {
    // A door of its own, whose address has two requests a minute.
    const tight = new Hono();
    publicRoutes(tight, {
      surface: createPublicSurface({ dataDir: dir, store: new MemoryRunStore() }),
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      registry: () => ({}),
      stepSources: () => ({}),
      artifacts: artifacts(),
      fileHeaders: (path) => ({ "content-type": path.endsWith(".jpg") ? "image/jpeg" : "text/plain; charset=utf-8", "content-security-policy": "sandbox" }),
      liveStatus: () => "stale",
      ratePerMinute: 2,
    });
    for (let i = 1; i <= 2; i++) for (const p of ["page-1.jpg", "page-2.jpg"]) assert.equal((await tight.request(links.link("run-ana", `tasks/t1/${p}`).small!)).status, 200);
    // The address still has its two requests this minute.
    assert.notEqual((await tight.request("/public")).status, 429);
    assert.notEqual((await tight.request("/public")).status, 429);
    assert.equal((await tight.request("/public")).status, 429);
  });

  it("a page may load its own server's file links, and the kit is told where", () => {
    const html = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${cspFor(["https://tiles.example"])}"><title>t</title></head></html>`;
    const served = withFileLinks(html, "https://box.example");
    assert.match(served, /img-src data: blob: https:\/\/box\.example\/public\/files\/ https:\/\/tiles\.example;/);
    // Nothing else widened: connect-src stays the page's own.
    assert.match(served, /connect-src data: blob:;/);
    assert.ok(served.includes(`<meta name="${FILES_META}" content="https://box.example/public/files/">`));
    // Under a mount (mcp's /lab), the mount's.
    assert.ok(withFileLinks(html, "https://host.example/lab/").includes(`content="https://host.example/lab/public/files/"`));
    // A base that could end the policy's list changes nothing.
    assert.equal(withFileLinks(html, "https://box.example/a;b"), html);
  });
});
