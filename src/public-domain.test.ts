// Custom domains at the origin (plans/public-surface.md §9): a host a public
// app lists gets that app alone at `/`; any other host gets what it did.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { createRegistry } from "./steps/registry.js";
import { kitForTests } from "./test-util/app-kit.js";
import { appOfDomain, normalizeSurface } from "./public-surface.js";

const PAGE = `<!doctype html><html><head><title>strut</title></head><body></body></html>`;

describe("appOfDomain", () => {
  it("finds the app that lists the host, and none for another", () => {
    const s = normalizeSurface({ apps: [{ name: "a", domains: ["a.example.com"] }, { name: "b", domains: ["b.example.com", "www.b.example.com"] }] });
    assert.equal(appOfDomain(s, "b.example.com"), "b");
    assert.equal(appOfDomain(s, "www.b.example.com"), "b");
    assert.equal(appOfDomain(s, "c.example.com"), undefined);
    assert.equal(appOfDomain(s, ""), undefined);
  });
});

describe("a custom domain at /", () => {
  let root: string;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  let saved: string | undefined;
  const KEY = "domain-test-key";

  before(async () => {
    saved = process.env["STRUT_API_KEY"];
    process.env["STRUT_API_KEY"] = KEY;
    const kit = await kitForTests();
    root = await mkdtemp(join(tmpdir(), "strut-domain-"));
    await mkdir(join(root, "web"), { recursive: true });
    await writeFile(join(root, "web", "index.html"), PAGE);
    const workspace = new WorkspaceManager(join(root, "ws"));
    strut = await createStrut({
      // As a Stadeum box sets STRUT_PUBLIC_URL: a domain's links still name the domain.
      publicUrl: "https://strut.box.example",
      workspace, store: new MemoryRunStore(), registry: await createRegistry([]), kit, webDist: join(root, "web"), scheduler: false, views: false,
      job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
    const dir = join(root, "apps", "bench");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "app.yaml"), "title: Bench\ndescription: A bench.\n");
    await writeFile(join(dir, "src", "App.tsx"), "export default function App() { return <p>hi</p>; }\n");
    const r = await strut.apps.publish(dir, "bench", { surface: "person" });
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    const put = await strut.app.request("/public-view", {
      method: "PUT",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ apps: [{ name: "bench", domains: ["bench.example.com"] }, { name: "gone", domains: ["gone.example.com"] }] }),
    });
    assert.equal(put.status, 200, await put.clone().text());
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    if (saved === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = saved;
    await rm(root, { recursive: true, force: true });
  });

  it("a listed host gets the app alone, with its title, its links on the domain; a forwarded host counts", async () => {
    for (const headers of [{ host: "bench.example.com", "x-forwarded-proto": "https" }, { host: "edge.internal", "x-forwarded-host": "Bench.Example.com:443", "x-forwarded-proto": "https" }]) {
      const html = await (await strut.app.request("/", { headers })).text();
      assert.match(html, /<meta name="strut-serve" content="bench" \/>/);
      assert.match(html, /<title>Bench<\/title>/);
      assert.match(html, /<meta name="description" content="A bench\." \/>/);
      assert.match(html, /<meta property="og:url" content="https:\/\/bench\.example\.com\/" \/>/);
    }
  });

  it("a listed app that cannot be read is nothing served, never strut's own UI", async () => {
    const html = await (await strut.app.request("/", { headers: { host: "gone.example.com" } })).text();
    assert.match(html, /<meta name="strut-serve" content="" \/>/);
    assert.match(html, /<title>strut<\/title>/);
  });

  it("GET /public/domain says yes for a listed host alone, with no credential: what a proxy asks before a certificate", async () => {
    const yes = await strut.app.request("/public/domain?domain=bench.example.com");
    assert.equal(yes.status, 200);
    assert.deepEqual(await yes.json(), { app: "bench" });
    assert.equal((await strut.app.request("/public/domain?domain=Bench.Example.com")).status, 200, "a name in any case");
    for (const q of ["?domain=other.example.com", "?domain=strut.box.example", "?domain=", ""]) {
      assert.equal((await strut.app.request(`/public/domain${q}`)).status, 404, q);
    }
  });

  it("another host gets the page as before; ?shell=1 with the key is strut's own UI", async () => {
    const other = await (await strut.app.request("/", { headers: { host: "other.example.com" } })).text();
    assert.doesNotMatch(other, /strut-serve/);
    assert.doesNotMatch(other, /manifest\.webmanifest|serviceWorker/);
    const shell = await (await strut.app.request("/?shell=1", { headers: { host: "bench.example.com", authorization: `Bearer ${KEY}` } })).text();
    assert.doesNotMatch(shell, /strut-serve/);
  });

  it("custom domain serves PWA meta tags, dynamic /manifest.webmanifest, PNG icons, and minimal network-first /sw.js", async () => {
    const headers = { host: "bench.example.com", "x-forwarded-proto": "https" };
    const html = await (await strut.app.request("/", { headers })).text();
    assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest" \/>/);
    assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="\/pwa-icon-180\.png" \/>/);
    assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes" \/>/);
    assert.match(html, /<meta name="theme-color" content="#0a0a0a" \/>/);
    assert.match(html, /viewport-fit=cover/);
    assert.match(html, /navigator\.serviceWorker\.register\("\/sw\.js"/);

    const manifestRes = await strut.app.request("/manifest.webmanifest", { headers });
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get("content-type") ?? "", /application\/manifest\+json/);
    const manifest = (await manifestRes.json()) as {
      name: string;
      short_name: string;
      description?: string;
      start_url: string;
      scope: string;
      display: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
    };
    assert.equal(manifest.name, "Bench");
    assert.equal(manifest.short_name, "Bench");
    assert.equal(manifest.description, "A bench.");
    assert.equal(manifest.start_url, "/");
    assert.equal(manifest.scope, "/");
    assert.equal(manifest.display, "standalone");
    assert.deepEqual(
      manifest.icons.map((i) => [i.src, i.sizes, i.type, i.purpose]),
      [
        ["/pwa-icon-192.png", "192x192", "image/png", "any"],
        ["/pwa-icon-512.png", "512x512", "image/png", "any"],
        ["/pwa-icon-512-maskable.png", "512x512", "image/png", "maskable"],
      ],
    );

    const { default: sharp } = await import("sharp");
    for (const [path, size] of [
      ["/pwa-icon-180.png", 180],
      ["/pwa-icon-192.png", 192],
      ["/pwa-icon-512.png", 512],
      ["/pwa-icon-512-maskable.png", 512],
    ] as const) {
      const res = await strut.app.request(path, { headers });
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get("content-type"), "image/png");
      const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
      assert.equal(meta.format, "png");
      assert.equal(meta.width, size);
      assert.equal(meta.height, size);
    }

    const swRes = await strut.app.request("/sw.js", { headers });
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get("content-type") ?? "", /application\/javascript/);
    assert.equal(swRes.headers.get("service-worker-allowed"), "/");
    const sw = await swRes.text();
    assert.match(sw, /addEventListener\("fetch"/);
    assert.match(sw, /fetch\(req\)/);
    assert.doesNotMatch(sw, /\bcaches\b/, "minimal network-first SW never caches API responses");

    // Non-custom-domain host and unavailable custom-domain app return 404 for PWA assets.
    for (const badHost of ["other.example.com", "gone.example.com"]) {
      for (const p of ["/manifest.webmanifest", "/sw.js", "/pwa-icon-180.png", "/pwa-icon-192.png", "/pwa-icon-512.png", "/pwa-icon-512-maskable.png"]) {
        const res = await strut.app.request(p, { headers: { host: badHost } });
        assert.equal(res.status, 404, `${badHost}${p}`);
      }
    }
  });
});
