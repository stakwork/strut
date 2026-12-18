import { test } from "node:test";
import assert from "node:assert/strict";
import { liveUntil, testBannerLine } from "./test-banner";

/** A local time today as an ISO string, so the line reads it back as written. */
const at = (h: number, m: number) => new Date(2026, 11, 17, h, m).toISOString();
const now = new Date(2026, 11, 17, 13, 30).getTime();

test("testBannerLine: the latest live test's end, local HH:MM; nothing once every test has ended", () => {
  assert.equal(testBannerLine([], now), null);
  assert.equal(testBannerLine([{ until: at(14, 5) }], now), "Load test running until 14:05");
  assert.equal(testBannerLine([{ until: at(9, 0) }, { until: at(14, 5) }, { until: at(13, 45) }], now), "Load test running until 14:05");
  // At `until` it is gone, without another read.
  assert.equal(testBannerLine([{ until: at(14, 5) }], new Date(2026, 11, 17, 14, 5).getTime()), null);
  assert.equal(testBannerLine([{ until: at(9, 0) }], now), null, "an ended test that was not deleted");
  assert.equal(liveUntil([{ until: "not a time" }], now), null);
});
