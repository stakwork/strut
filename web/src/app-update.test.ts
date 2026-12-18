import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildStamp, detectAppUpdate, updateKey } from "./app-update.js";

describe("app-update", () => {
  it("buildStamp changes when builtAt, hash, or imported kit version/hash changes", () => {
    assert.equal(buildStamp(null), null);
    assert.equal(buildStamp({}), null);
    const a = buildStamp({
      builtAt: "2026-12-17T04:43:00.000Z",
      hash: "abc",
      imports: [
        { name: "strut/views", version: "v30", hash: "h30" },
        { name: "kit/other", version: "v1", hash: "h1" },
      ],
    });
    const aReordered = buildStamp({
      builtAt: "2026-12-17T04:43:00.000Z",
      hash: "abc",
      imports: [
        { name: "kit/other", version: "v1", hash: "h1" },
        { name: "strut/views", version: "v30", hash: "h30" },
      ],
    });
    const bRebuiltInPlace = buildStamp({
      builtAt: "2026-12-17T19:18:00.000Z",
      hash: "abc",
      imports: [
        { name: "strut/views", version: "v31", hash: "h31" },
        { name: "kit/other", version: "v1", hash: "h1" },
      ],
    });
    assert.ok(a);
    assert.equal(a, aReordered, "import order does not affect stamp");
    assert.notEqual(a, bRebuiltInPlace, "in-place rebuild with newer strut/views changes stamp");
  });

  it("detectAppUpdate catches newer versions and in-place rebuilds", () => {
    const s1 = buildStamp({ builtAt: "2026-12-17T04:43:00.000Z", hash: "h1" });
    const s2 = buildStamp({ builtAt: "2026-12-17T19:18:00.000Z", hash: "h1" });

    assert.equal(
      detectAppUpdate({ loadedVersion: "v44", loadedStamp: s1, liveVersion: "v44", latestStamp: s1 }),
      null,
      "up to date",
    );

    const newerVersion = detectAppUpdate({ loadedVersion: "v44", loadedStamp: s1, liveVersion: "v45", latestStamp: null });
    assert.deepEqual(newerVersion, { version: "v45", rebuilt: false, stamp: null }, "new version deployed");

    const rebuilt = detectAppUpdate({ loadedVersion: "v44", loadedStamp: s1, liveVersion: "v44", latestStamp: s2 });
    assert.deepEqual(rebuilt, { version: "v44", rebuilt: true, stamp: s2 }, "same version rebuilt in place");

    // Pinned version ignores liveVersion change, but still detects an in-place rebuild
    assert.equal(
      detectAppUpdate({ loadedVersion: "v44", loadedStamp: s1, liveVersion: "v45", latestStamp: s1, pinnedVersion: true }),
      null,
      "pinned version does not nag for newer activeVersion",
    );
    assert.deepEqual(
      detectAppUpdate({ loadedVersion: "v44", loadedStamp: s1, liveVersion: "v45", latestStamp: s2, pinnedVersion: true }),
      { version: "v44", rebuilt: true, stamp: s2 },
      "pinned version still detects in-place rebuild",
    );

    // updateKey distinguishes successive updates
    assert.notEqual(updateKey(newerVersion!), updateKey(rebuilt!));
  });
});
