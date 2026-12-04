import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { apiFetch, onHostSignInEnd, onUnauthorized, signOut, watchedFetch } from "./api";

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
