import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { apiFetch, artifactUrl, fileScope, onHostSignInEnd, onUnauthorized, signOut, watchedFetch } from "./api";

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


describe("artifact reload helpers", () => {
  const g = globalThis as { fetch: typeof fetch };
  const savedFetch = g.fetch;

  afterEach(() => {
    g.fetch = savedFetch;
  });

  it("artifactUrl appends a cache-buster query param when bust is given", () => {
    assert.equal(artifactUrl("/jobs/j1/files/page.html", "tok123"), "/jobs/j1/files/page.html?t=tok123");
    assert.equal(artifactUrl("/jobs/j1/files/page.html", "tok123", 1), "/jobs/j1/files/page.html?t=tok123&_r=1");
    assert.equal(artifactUrl("/jobs/j1/files/page.html", "", 2), "/jobs/j1/files/page.html?_r=2");
    assert.equal(artifactUrl("/peers/p1/jobs/j1/files/page.html", "tok123", 1), "/peers/p1/jobs/j1/files/page.html");
  });

  it("fileScope caches by scope and bypasses cache with fresh: true", async () => {
    let calls = 0;
    const inits: Array<RequestInit | undefined> = [];
    g.fetch = (async (_url: unknown, init?: RequestInit) => {
      calls++;
      inits.push(init);
      return new Response(JSON.stringify({ files: [`v${calls}.md`], token: `t${calls}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const first = await fileScope("/jobs/reload-test/files/v1.md");
    const cached = await fileScope("/jobs/reload-test/files/v1.md");
    assert.deepEqual(first, { files: ["v1.md"], token: "t1" });
    assert.deepEqual(cached, first);
    assert.equal(calls, 1);

    const fresh = await fileScope("/jobs/reload-test/files/v1.md", { fresh: true });
    assert.deepEqual(fresh, { files: ["v2.md"], token: "t2" });
    assert.equal(calls, 2);
    assert.equal(inits[1]?.cache, "no-store");
  });
});
