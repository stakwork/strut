import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { alertLine, fmtBytes, sweepOffNote } from "./disk.js";

describe("disk: the words", () => {
  it("sizes", () => {
    assert.equal(fmtBytes(500_000), "500 KB");
    assert.equal(fmtBytes(250_000_000), "250 MB");
    assert.equal(fmtBytes(3_400_000_000), "3.4 GB");
  });
  it("the alert and the refused sweep", () => {
    assert.match(alertLine({ freePct: 12.34, freeGB: 5 }), /12\.3% free \(5\.0 GB\)/);
    assert.match(sweepOffNote("sweep_off: sweeping is not enabled") ?? "", /Sweep, then alert/);
    assert.equal(sweepOffNote("sweep_busy: x"), null);
  });
});
