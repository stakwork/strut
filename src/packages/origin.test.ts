import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { followedFrom, itemOrigin, originResolver, refRepository } from "./origin.js";

describe("an item's origin line", () => {
  it("names a followed ref's repository, and its branch when it names one", () => {
    assert.equal(refRepository("git+https://github.com/acme/moon@stable#pkg"), "github.com/acme/moon");
    assert.equal(refRepository("git+https://github.com/acme/moon.git@main"), "github.com/acme/moon");
    assert.equal(followedFrom("git+https://github.com/acme/moon@stable#pkg"), "github.com/acme/moon (stable)");
    assert.equal(followedFrom("git+https://github.com/acme/moon"), "github.com/acme/moon");
  });

  it("says each state in its few words", () => {
    assert.equal(itemOrigin({ package: "acme/moon" }), "package acme/moon");
    assert.equal(itemOrigin({ package: "acme/moon" }, { url: "https://github.com/me/moon" }), "repo github.com/me/moon, opened here");
    assert.equal(itemOrigin({ package: "acme/moon" }, undefined, undefined, { ref: "git+https://github.com/acme/moon@stable" }), "package acme/moon, followed from github.com/acme/moon (stable)");
    assert.equal(itemOrigin({ package: "acme/moon" }, undefined, undefined, {}), "package acme/moon, followed");
    assert.equal(itemOrigin({ seeded: true, package: "acme/moon" }, undefined, "github.com/stakwork/strut"), "strut's own, from github.com/stakwork/strut");
  });

  it("resolves names by their package's prefix", () => {
    const origin = originResolver(["acme/moon", "acme/sun"], [{ package: "acme/sun", url: "https://github.com/me/sun" }], undefined, new Map([["acme/moon", { ref: "git+https://github.com/acme/moon@stable" }]]));
    assert.equal(origin("acme/moon/score"), "package acme/moon, followed from github.com/acme/moon (stable)");
    assert.equal(origin("acme/sun/score"), "repo github.com/me/sun, opened here");
    assert.equal(origin("acme/star/score"), undefined);
    assert.equal(origin("score"), undefined);
  });
});
