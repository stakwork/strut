/**
 * A scale run's numbers and walls (plans/scale-tests.md item 6), pure: the
 * seconds, the goal clearly broken, and each wall lined up with the pulse
 * at its moment (the wait that grew, the query that took the time, the
 * loop, memory) and the slowest calls before it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { PulseSample } from "../pulse.js";
import { findWalls, goalWatch, pulseAt, recentWindow, secondsOf, windowP95, type Ended, type Placed } from "./walls.js";

const T0 = 1_000_000;
const MB = 1e6;

/** A pulse sample at second `s`, `patch` over a quiet one. */
function sample(s: number, patch: Partial<PulseSample> = {}): Placed {
  const at = T0 + (s + 1) * 1000;
  return {
    at,
    sample: {
      at,
      loop: { p50: 1, p99: 5, max: 8 },
      memory: { heapUsed: 100 * MB, heapLimit: 4000 * MB, rss: 300 * MB, gcMs: 0 },
      cpu: 20,
      http: { inFlight: 3, done: { "2xx": 10 }, p95: 50 },
      runs: { inFlight: 1, public: 1, publicMax: 50, wakesPending: 0 },
      waits: {},
      graph: { count: 5, ms: 10, queries: [], slowest: [] },
      refused: {},
      models: { inFlight: 0, done: 0, p95: 0 },
      disk: { free: null },
      ...patch,
    },
  };
}

/** `n` calls ending in second `s`, each taking `ms`. */
function calls(s: number, n: number, ms: number, end: Ended["end"] = "ok", refused?: string): Ended[] {
  return Array.from({ length: n }, (_, k) => ({ app: "game", journey: "play", type: "app/state", sent: T0 + s * 1000 + 10 + k - ms, ms, end, ...(refused ? { refused } : {}) }));
}

describe("a scale run's seconds and walls (plans/scale-tests.md item 6)", () => {
  it("the seconds: people from their spans, calls and their p95, errors, and the pulse's sample of each", () => {
    const pulse = [sample(0), sample(1, { loop: { p50: 2, p99: 40, max: 60 }, cpu: 90 })];
    const seconds = secondsOf({
      start: T0,
      end: T0 + 2000,
      calls: [...calls(0, 4, 100), ...calls(1, 2, 300), ...calls(1, 1, 5, "refused", "address.requests")],
      spans: [{ from: T0, to: T0 + 1500 }, { from: T0 + 500, to: T0 + 2000 }, { from: T0 + 1200, to: T0 + 2000 }],
      pulse,
    });
    assert.deepEqual(seconds.map((s) => [s.t, s.people, s.calls, s.p95, s.errors, s.loop, s.cpu]), [
      [0, 2, 4, 100, 0, 5, 20],
      [1, 3, 3, 300, 1, 40, 90],
    ]);
  });

  it("the goal is clearly broken by more errors than it allows, or a p95 over it for BROKEN_S seconds in a row", () => {
    const errors = goalWatch({ p95Ms: 1000, errors: 1 });
    assert.equal(errors.check({ errors: 1, p95: 10 }), undefined);
    assert.equal(errors.check({ errors: 2, p95: 10 }), "2 errors, more than the goal's 1");

    const slow = goalWatch({ p95Ms: 1000, errors: 10 }, { brokenS: 3 });
    const recent = recentWindow(2);
    const said: Array<string | undefined> = [];
    for (let s = 0; s < 6; s++) {
      for (const c of calls(s, 5, s < 2 ? 100 : 2000)) recent.add(c);
      said.push(slow.check({ errors: 0, p95: recent.p95(T0 + (s + 1) * 1000) }));
    }
    assert.deepEqual(said.slice(0, 4), [undefined, undefined, undefined, undefined], "over the goal, not yet for long");
    assert.equal(said[4], "p95 2.0 s for 3 s, over the goal's 1.0 s");
    assert.equal(goalWatch(undefined).check({ errors: 5, p95: 9000 }), undefined, "no goal: never broken");
  });

  it("walls line up with the pulse: the p95 turning, the wait that grew and the query that took the time then, and the slowest calls", () => {
    const all: Ended[] = [];
    const pulse: Placed[] = [];
    for (let s = 0; s < 30; s++) {
      const turned = s >= 15;
      all.push(...calls(s, 10, turned ? 2400 : 120));
      pulse.push(
        sample(s, turned
          ? {
              loop: { p50: 3, p99: 180, max: 400 },
              waits: { "public-runs": { count: 40, ms: 9000, max: 900 }, projector: { count: 2, ms: 20, max: 15 } },
              graph: {
                count: 300,
                ms: 4000,
                queries: [{ query: "MATCH (n) WHERE n.name = $1 RETURN n", count: 280, ms: 3900, max: 390, readsEvery: true }],
                slowest: [{ query: "MATCH (n) WHERE n.name = $1 RETURN n", ms: 390, plan: ["AllNodesScan"], readsEvery: true }],
              },
              refused: { "public-runs.full": 3 },
              runs: { inFlight: 60, public: 50, publicMax: 50, wakesPending: 0 },
            }
          : { waits: { projector: { count: 2, ms: 20, max: 15 } } }),
      );
    }
    const seconds = secondsOf({ start: T0, end: T0 + 30_000, calls: all, spans: [], pulse });
    const walls = findWalls({ start: T0, loadEnd: T0 + 30_000, end: T0 + 30_000, calls: all, seconds, pulse });
    const p95 = walls.find((w) => w.kind === "p95");
    assert.ok(p95, JSON.stringify(walls));
    assert.equal(p95.t, 15, "the moment it turned");
    assert.match(p95.what, /^p95 120 ms → 2\.4 s at \d+ people$/);
    assert.deepEqual(p95.pulse.wait, { name: "public-runs", count: 80, ms: 18000, max: 900 }, "the wait that grew, over the seconds at the moment");
    assert.equal(p95.pulse.query?.query, "MATCH (n) WHERE n.name = $1 RETURN n");
    assert.equal(p95.pulse.query?.readsEvery, true);
    assert.deepEqual(p95.pulse.slowestQuery?.plan, ["AllNodesScan"]);
    assert.deepEqual(p95.pulse.loop, [5, 180], "the event loop before and at the moment");
    assert.deepEqual(p95.pulse.refused, { "public-runs.full": 6 });
    assert.deepEqual(p95.pulse.runs, { public: 50, publicMax: 50, inFlight: 60 });
    assert.equal(p95.slowest[0]?.ms, 2400, "the slowest calls just before it");
    assert.equal(walls.filter((w) => w.kind === "p95").length, 1, "a p95 that stays up is one wall");
  });

  it("an error of a kind not seen before is a wall (a refusal by its budget), once per kind", () => {
    const all = [...calls(0, 20, 50), ...calls(4, 2, 5, "refused", "address.requests"), ...calls(6, 3, 5, "refused", "address.requests"), ...calls(8, 1, 30_000, "timeout")];
    const pulse = Array.from({ length: 10 }, (_, s) => sample(s, s === 4 ? { refused: { "address.requests": 2 } } : {}));
    const seconds = secondsOf({ start: T0, end: T0 + 10_000, calls: all, spans: [], pulse });
    const walls = findWalls({ start: T0, loadEnd: T0 + 10_000, end: T0 + 10_000, calls: all, seconds, pulse });
    const errors = walls.filter((w) => w.kind === "errors");
    assert.deepEqual(errors.map((w) => [w.t, w.errors]), [
      [4, { kind: "address.requests", n: 5 }],
      [8, { kind: "timeout", n: 1 }],
    ]);
    assert.deepEqual(errors[0]!.pulse.refused, { "address.requests": 2 }, "lined up with the refusals the pulse counted then");
  });

  it("memory that does not come back down after the load stops is a wall; memory that does is none", () => {
    const run = (left: number) => {
      const pulse = Array.from({ length: 40 }, (_, s) => sample(s, { memory: { heapUsed: (s < 5 ? 100 : s < 30 ? 600 : left) * MB, heapLimit: 4000 * MB, rss: 900 * MB, gcMs: 0 } }));
      const seconds = secondsOf({ start: T0, end: T0 + 40_000, calls: [], spans: [], pulse });
      return findWalls({ start: T0, loadEnd: T0 + 30_000, end: T0 + 40_000, calls: [], seconds, pulse });
    };
    const kept = run(450);
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.kind, "memory");
    assert.match(kept[0]!.what, /^heap 100 MB → 450 MB, still up after the load stopped$/);
    assert.deepEqual(run(110), [], "back down: no wall");
  });

  it("the windowed p95 reads only the ok calls that ended in the window, kept as they end or read from all", () => {
    const all = [...calls(0, 10, 100), ...calls(5, 10, 900), ...calls(5, 3, 5000, "timeout")];
    assert.equal(windowP95(all, T0 + 6000, 2), 900);
    assert.equal(windowP95(all, T0 + 3000, 2), 0);
    const recent = recentWindow(2);
    for (const c of all) recent.add(c);
    assert.equal(recent.p95(T0 + 6000), 900);
    assert.equal(recent.p95(T0 + 9000), 0, "older calls drop out");
    assert.deepEqual(pulseAt([], T0), {}, "no pulse at the moment: nothing to line up");
  });
});
