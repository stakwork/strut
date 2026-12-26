import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  clearLinkPreviewCache,
  decodeHtmlEntities,
  displayHost,
  fetchLinkPreview,
  isFrameableHeaders,
  parseHtmlLinkMetadata,
  shortenedTitle,
} from "./link-preview.js";

describe("link-preview parsing", () => {
  it("extracts og:title, og:description, and declared favicon over defaults", () => {
    const html = `<!doctype html><html><head>
      <title>Fallback Title</title>
      <meta property="og:title" content="Job.md &mdash; Strut &amp; Co">
      <meta name="description" content="Plain desc">
      <meta property="og:description" content="OG &ldquo;quoted&rdquo; description">
      <link rel="shortcut icon" href="/assets/icon.png">
    </head><body></body></html>`;
    const meta = parseHtmlLinkMetadata(html, new URL("https://github.com/stakwork/strut/blob/main/src/concepts/Job.md"));
    assert.equal(meta.host, "github.com");
    assert.equal(meta.title, "Job.md — Strut & Co");
    assert.equal(meta.description, "OG “quoted” description");
    assert.equal(meta.faviconUrl, "https://github.com/assets/icon.png");
  });

  it("falls back to <title> and /favicon.ico when meta/link tags are absent", () => {
    const html = "<html><head><title>  Hello   World &#39;26 </title></head></html>";
    const meta = parseHtmlLinkMetadata(html, new URL("https://example.org/docs/page"));
    assert.equal(meta.title, "Hello World '26");
    assert.equal(meta.description, null);
    assert.equal(meta.faviconUrl, "https://example.org/favicon.ico");
  });

  it("decodes numeric and named HTML entities and shortens long titles", () => {
    assert.equal(decodeHtmlEntities("A &#x26; B &#60;C&#62; &hellip;"), "A & B <C> …");
    assert.equal(shortenedTitle("  one   two   three  ", 10), "one two t…");
    assert.equal(displayHost("https://docs.example.com/a/b"), "docs.example.com");
  });

  it("evaluates X-Frame-Options and CSP frame-ancestors", () => {
    assert.equal(isFrameableHeaders({}), true);
    assert.equal(isFrameableHeaders({ "x-frame-options": "DENY" }), false);
    assert.equal(isFrameableHeaders({ "x-frame-options": "SAMEORIGIN" }), false);
    assert.equal(isFrameableHeaders({ "content-security-policy": "default-src 'self'; frame-ancestors 'none'" }), false);
    assert.equal(isFrameableHeaders({ "content-security-policy": "frame-ancestors 'self'" }, "https://box.example"), false);
    assert.equal(isFrameableHeaders({ "content-security-policy": "frame-ancestors https://box.example" }, "https://box.example"), true);
    assert.equal(isFrameableHeaders({ "content-security-policy": "frame-ancestors https://*.example" }, "https://box.example"), true);
    assert.equal(isFrameableHeaders({ "content-security-policy": "frame-ancestors *" }), true);
  });
});

describe("fetchLinkPreview", () => {
  beforeEach(() => clearLinkPreviewCache());

  it("fetches HTML metadata, favicon data URL, and frameability with caching", async () => {
    let pageCalls = 0;
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u === "https://example.com/guide") {
        pageCalls++;
        return new Response(
          `<html><head><title>Guide Page</title><link rel="icon" href="/fav.png"></head></html>`,
          {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "x-frame-options": "DENY",
            },
          },
        );
      }
      if (u === "https://example.com/fav.png") {
        return new Response(pngBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const lookup = async () => ["93.184.216.34"];
    const first = await fetchLinkPreview("https://example.com/guide", { fetch: fakeFetch, lookup });
    assert.equal(first.host, "example.com");
    assert.equal(first.title, "Guide Page");
    assert.equal(first.frameable, false);
    assert.equal(first.favicon, `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`);
    assert.equal(pageCalls, 1);

    // Cached second call does not hit fetch again.
    const second = await fetchLinkPreview("https://example.com/guide#section", { fetch: fakeFetch, lookup });
    assert.deepEqual(second, first);
    assert.equal(pageCalls, 1);
  });

  it("blocks private/loopback addresses and returns a graceful fallback", async () => {
    let called = false;
    const fakeFetch = (async () => {
      called = true;
      return new Response("secret", { status: 200 });
    }) as typeof globalThis.fetch;

    const res = await fetchLinkPreview("http://127.0.0.1:8080/admin", { fetch: fakeFetch, skipCache: true });
    assert.equal(called, false);
    assert.equal(res.host, "127.0.0.1");
    assert.equal(res.title, null);
    assert.equal(res.favicon, null);
    assert.equal(res.frameable, false);
  });

  it("rejects non-http(s) URLs", async () => {
    await assert.rejects(() => fetchLinkPreview("javascript:alert(1)"), /Only http\(s\)/);
  });
});
