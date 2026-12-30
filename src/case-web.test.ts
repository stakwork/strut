/** A case's web (src/case-web.ts): the sites its fixtures name, answered from them; every other site real. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { HttpCapability } from "./capabilities.js";
import { fixtureWeb, webFixtureSchema } from "./case-web.js";

const real: HttpCapability = async (url) => ({ status: 299, ok: true, headers: {}, body: { real: url } });
const web = fixtureWeb(
  [
    { url: "https://api.example.test/items?kind=a", body: { items: ["a1"] } },
    { url: "https://api.example.test/items", body: { items: ["all"] } },
    { url: "https://api.example.test/deploy", method: "POST", status: 503, body: { message: "maintenance" } },
    { url: "https://api.example.test/me", headers: { authorization: "Bearer k-1" }, body: "you" },
    { url: "https://api.example.test/v1/listpays", json: { payment_hash: "aa", filter: { status: true } }, body: { pays: ["aa"] } },
    { url: "https://api.example.test/v1/listpays", body: { pays: ["aa", "bb"] } },
  ],
  real,
);

describe("a case's web", () => {
  it("answers a request to a fixture's page from it, the first that matches, its query parameters on the request", async () => {
    assert.deepEqual((await web("https://api.example.test/items?kind=a&limit=5")).body, { items: ["a1"] });
    assert.deepEqual((await web("https://api.example.test/items", { query: { kind: "a" } })).body, { items: ["a1"] }, "the query option is the URL's");
    assert.deepEqual((await web("https://api.example.test/items/?kind=b")).body, { items: ["all"] }, "a fixture without a parameter matches any; a trailing slash is the same page");
    const r = await web("https://api.example.test/items");
    assert.equal(r.status, 200);
    assert.equal(r.ok, true);
    assert.equal(r.headers["content-type"], "application/json");
  });

  it("matches a method when the fixture names one, answers its status, and a copy of its body each time", async () => {
    const posted = await web("https://api.example.test/deploy", { method: "post", body: { tag: "v1" } });
    assert.equal(posted.status, 503);
    assert.equal(posted.ok, false);
    assert.equal((await web("https://api.example.test/deploy", { body: { tag: "v1" } })).status, 503, "a body with no method is a POST");
    assert.equal((await web("https://api.example.test/deploy")).status, 404, "a GET of it is no page");
    (posted.body as { message: string }).message = "changed";
    assert.deepEqual((await web("https://api.example.test/deploy", { method: "POST" })).body, { message: "maintenance" });
  });

  it("answers 404 for another page of a site it names, 401 without the headers a fixture asks for, and sends every other site to the real web", async () => {
    const missing = await web("https://api.example.test/nothing");
    assert.equal(missing.status, 404);
    assert.match(JSON.stringify(missing.body), /GET \/nothing/);
    assert.equal((await web("https://api.example.test/me")).status, 401);
    assert.equal((await web("https://api.example.test/me", { headers: { Authorization: "Bearer k-2" } })).status, 401);
    const me = await web("https://api.example.test/me", { headers: { Authorization: "Bearer k-1" } });
    assert.equal(me.body, "you");
    assert.equal(me.headers["content-type"], "text/plain");
    assert.deepEqual((await web("https://other.example.test/items")).body, { real: "https://other.example.test/items" });
    assert.deepEqual((await web("http://api.example.test/items")).body, { real: "http://api.example.test/items" }, "a site is its scheme, host and port");
  });

  it("matches the values a fixture's json gives at those keys of the request's JSON body, as an RPC's parameters", async () => {
    const one = await web("https://api.example.test/v1/listpays", { method: "POST", body: { filter: { status: true }, payment_hash: "aa", limit: 5 } });
    assert.deepEqual(one.body, { pays: ["aa"] }, "keys in any order, and more of them");
    assert.deepEqual((await web("https://api.example.test/v1/listpays", { method: "POST", body: JSON.stringify({ payment_hash: "aa", filter: { status: true } }) })).body, { pays: ["aa"] }, "a body sent as JSON text");
    assert.deepEqual((await web("https://api.example.test/v1/listpays", { method: "POST", body: { payment_hash: "bb" } })).body, { pays: ["aa", "bb"] }, "another value matches the next fixture");
    assert.deepEqual((await web("https://api.example.test/v1/listpays", { method: "POST" })).body, { pays: ["aa", "bb"] });
  });

  it("reads a fixture strictly: a URL, and no field it does not know", () => {
    assert.equal(webFixtureSchema.safeParse({ url: "not a url" }).success, false);
    assert.equal(webFixtureSchema.safeParse({ url: "https://a.test/", reply: 1 }).success, false);
    assert.equal(webFixtureSchema.safeParse({ url: "https://a.test/", body: [1] }).success, true);
  });
});
