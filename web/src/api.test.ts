import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { apiFetch, fetchPublicAppDocument, fetchRemotePublicAppDocument, getPublicApp, getRemotePublicApp, onHostSignInEnd, onUnauthorized, signOut, watchedFetch } from "./api";
import { setVisitorSession } from "./visitor-signin";

// The page is told ONCE that the server refused its credential, whichever
// request met the 401: one of the UI's own (`apiFetch`) or the app host's
// MCP client's (`watchedFetch`) — an app left open past its session's end
// makes no other.
describe("a refused credential", () => {
  const g = globalThis as { fetch: typeof fetch; sessionStorage?: unknown };
  const saved = { fetch: g.fetch, sessionStorage: g.sessionStorage };
  let status = 401;
  let told: string[] = [];
  const store = new Map<string, string>();

  beforeEach(async () => {
    g.fetch = (async () => new Response("{}", { status })) as typeof fetch;
    g.sessionStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    status = 401;
    told = [];
    await signOut(); // a new page: nothing refused yet, no host's sign-in
    onUnauthorized(() => told.push("key"));
    onHostSignInEnd(() => told.push("host"));
  });
  afterEach(() => {
    onUnauthorized(null);
    onHostSignInEnd(null);
    g.fetch = saved.fetch;
    g.sessionStorage = saved.sessionStorage;
  });

  it("on an app's call tells the page, as on the UI's own, and only once", async () => {
    status = 200;
    assert.equal((await watchedFetch("http://strut.test/mcp", { method: "POST" })).status, 200);
    assert.deepEqual(told, []);
    status = 401;
    assert.equal((await watchedFetch("http://strut.test/mcp", { method: "POST" })).status, 401, "the caller still gets the answer");
    await watchedFetch("http://strut.test/mcp", { method: "POST" });
    await apiFetch("/jobs");
    assert.deepEqual(told, ["key"]);
  });

  it("in a tab a host signed in goes to the host's sign-in, never the key prompt", async () => {
    store.set("strut/hostSignIn", "1");
    await watchedFetch("http://strut.test/mcp", { method: "POST" });
    await apiFetch("/jobs");
    assert.deepEqual(told, ["host"]);
  });
});

describe("public app fetches and visitor auth", () => {
  const g = globalThis as { fetch: typeof fetch; localStorage?: unknown };
  const saved = { fetch: g.fetch, localStorage: g.localStorage };
  const ls = new Map<string, string>();
  let calls: Array<{ url: string; init?: RequestInit }> = [];

  beforeEach(() => {
    ls.clear();
    calls = [];
    g.localStorage = {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => void ls.set(k, v),
      removeItem: (k: string) => void ls.delete(k),
    };
    g.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      if (url.endsWith("/document")) return new Response("<html>ok</html>", { status: 200 });
      return new Response(JSON.stringify({ name: "demo", version: "v2", title: "Demo" }), { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    g.fetch = saved.fetch;
    g.localStorage = saved.localStorage;
  });

  it("same-origin getPublicApp and fetchPublicAppDocument send credentials: same-origin and visitorAuth(false)", async () => {
    setVisitorSession({ actor: "secp:abc", token: "vis-tok-123", exp: Date.now() + 60_000 });
    const info = await getPublicApp("demo");
    assert.equal(info?.version, "v2");
    const doc = await fetchPublicAppDocument("demo");
    assert.equal(doc, "<html>ok</html>");
    assert.equal(calls.length, 2);
    for (const c of calls) {
      assert.equal(c.init?.credentials, "same-origin");
      assert.deepEqual(c.init?.headers, { "x-strut-ui": "1", authorization: "Bearer vis-tok-123" });
    }
  });

  it("same-origin public app fetches still send x-strut-ui without authorization when anonymous", async () => {
    await getPublicApp("demo");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.init?.credentials, "same-origin");
    assert.deepEqual(calls[0]!.init?.headers, { "x-strut-ui": "1" });
  });

  it("remote public app fetches stay credentials: omit with no auth headers even when signed in locally", async () => {
    setVisitorSession({ actor: "secp:abc", token: "vis-tok-123", exp: Date.now() + 60_000 });
    await getRemotePublicApp("https://other.example", "demo");
    await fetchRemotePublicAppDocument("https://other.example", "demo");
    assert.equal(calls.length, 2);
    for (const c of calls) {
      assert.equal(c.init?.credentials, "omit");
      const h = (c.init?.headers ?? {}) as Record<string, string>;
      assert.equal(h["authorization"], undefined);
      assert.equal(h["x-strut-ui"], undefined);
      assert.equal(h["x-strut-visitor"], undefined);
    }
  });
});
