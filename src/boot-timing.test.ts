import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bootTiming } from "./boot-timing.js";

describe("bootTiming", () => {
  it("one line: the parts longest first, one named twice added up, the short ones as other", () => {
    let at = 0;
    const t = bootTiming(() => at);
    const part = (name: string, ms: number) => {
      at += ms;
      t.part(name);
    };
    part("steps", 1000);
    part("quick", 150);
    part("history", 2500);
    part("steps", 500);
    part("quicker", 100);
    assert.equal(t.line(), "[boot] 4.3 s: history 2.5 s, steps 1.5 s, other 0.3 s");
  });

  it("nothing over the least it names", () => {
    let at = 0;
    const t = bootTiming(() => at);
    at = 40;
    t.part("steps");
    assert.equal(t.line(), "[boot] 0.0 s: nothing slow");
  });
});
