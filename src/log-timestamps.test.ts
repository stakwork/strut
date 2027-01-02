import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatLogArgs, installLogTimestamps, type ConsoleLike } from "./log-timestamps.js";

const FIXED_ISO = "2026-12-22T10:15:30.123Z";
const fixedNow = () => new Date(FIXED_ISO);

describe("formatLogArgs", () => {
  it("prefixes plain string log lines with an ISO 8601 UTC timestamp", () => {
    assert.deepEqual(
      formatLogArgs(["[archive] on: finished runs' logs go to s3://bucket"], fixedNow),
      [`${FIXED_ISO} [archive] on: finished runs' logs go to s3://bucket`],
    );
    assert.deepEqual(
      formatLogArgs(["<-- GET /runs/active"], fixedNow),
      [`${FIXED_ISO} <-- GET /runs/active`],
    );
    assert.deepEqual(
      formatLogArgs(["--> GET /runs/active 200 13ms"], fixedNow),
      [`${FIXED_ISO} --> GET /runs/active 200 13ms`],
    );
  });

  it("preserves additional arguments and format specifiers", () => {
    const err = new Error("boom");
    assert.deepEqual(
      formatLogArgs(["[chat 1] failed:", err], fixedNow),
      [`${FIXED_ISO} [chat 1] failed:`, err],
    );
    assert.deepEqual(
      formatLogArgs(["hello %s (%d)", "world", 42], fixedNow),
      [`${FIXED_ISO} hello %s (%d)`, "world", 42],
    );
  });

  it("handles empty calls, empty strings, and non-string first arguments", () => {
    assert.deepEqual(formatLogArgs([], fixedNow), [FIXED_ISO]);
    assert.deepEqual(formatLogArgs([""], fixedNow), [FIXED_ISO]);
    assert.deepEqual(formatLogArgs([{ a: 1 }], fixedNow), [FIXED_ISO, { a: 1 }]);
  });

  it("keeps single-argument JSON object lines valid JSON with a timestamp field", () => {
    const [out] = formatLogArgs(
      [JSON.stringify({ event: "ready", port: 3000, host: "0.0.0.0" })],
      fixedNow,
    );
    assert.equal(typeof out, "string");
    assert.ok((out as string).includes('"event":"ready"'));
    assert.deepEqual(JSON.parse(out as string), {
      timestamp: FIXED_ISO,
      event: "ready",
      port: 3000,
      host: "0.0.0.0",
    });
  });

  it("does not overwrite an existing timestamp field on a JSON object line", () => {
    const line = JSON.stringify({ event: "custom", timestamp: "2020-01-01T00:00:00.000Z" });
    assert.deepEqual(formatLogArgs([line], fixedNow), [line]);
  });

  it("falls back to plain prefixing for invalid JSON or non-object JSON", () => {
    assert.deepEqual(formatLogArgs(["{not json}"], fixedNow), [`${FIXED_ISO} {not json}`]);
    assert.deepEqual(formatLogArgs(["[1,2,3]"], fixedNow), [`${FIXED_ISO} [1,2,3]`]);
    assert.deepEqual(formatLogArgs(["{}", "extra"], fixedNow), [`${FIXED_ISO} {}`, "extra"]);
  });
});

describe("installLogTimestamps", () => {
  it("wraps log, info, warn, error, and debug and restores them cleanly", () => {
    const seen: Array<{ method: string; args: unknown[] }> = [];
    const fake: ConsoleLike = {
      log: (...args) => void seen.push({ method: "log", args }),
      info: (...args) => void seen.push({ method: "info", args }),
      warn: (...args) => void seen.push({ method: "warn", args }),
      error: (...args) => void seen.push({ method: "error", args }),
      debug: (...args) => void seen.push({ method: "debug", args }),
    };

    const restore = installLogTimestamps(fake, fixedNow);
    fake.log("strut server: http://localhost:3000");
    fake.info("[info] hi");
    fake.warn("[warn] care");
    fake.error("[err] oops");
    fake.debug("[dbg] trace");
    fake.log(JSON.stringify({ event: "ready", port: 3000, host: "127.0.0.1" }));

    assert.deepEqual(seen, [
      { method: "log", args: [`${FIXED_ISO} strut server: http://localhost:3000`] },
      { method: "info", args: [`${FIXED_ISO} [info] hi`] },
      { method: "warn", args: [`${FIXED_ISO} [warn] care`] },
      { method: "error", args: [`${FIXED_ISO} [err] oops`] },
      { method: "debug", args: [`${FIXED_ISO} [dbg] trace`] },
      { method: "log", args: [JSON.stringify({ timestamp: FIXED_ISO, event: "ready", port: 3000, host: "127.0.0.1" })] },
    ]);

    // Idempotent: a second install does not double-timestamp.
    const noopRestore = installLogTimestamps(fake, fixedNow);
    seen.length = 0;
    fake.log("once");
    assert.deepEqual(seen, [{ method: "log", args: [`${FIXED_ISO} once`] }]);
    noopRestore();
    seen.length = 0;
    fake.log("still wrapped");
    assert.deepEqual(seen, [{ method: "log", args: [`${FIXED_ISO} still wrapped`] }]);

    // Restore returns the original methods.
    restore();
    seen.length = 0;
    fake.log("plain");
    assert.deepEqual(seen, [{ method: "log", args: ["plain"] }]);
  });
});
