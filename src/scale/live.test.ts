/**
 * The wall, live (plans/scale-tests.md item 6): a tile's frames at most 5
 * a second (`frameThrottle`, what the screencast and a look that streams
 * share), and the wall's read that waits for a newer frame and answers
 * only the frames the page does not have.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { frameThrottle, STREAM_FPS } from "../browser/service.js";
import { createWalls, ENDED_KEPT, VIEWER_GONE_MS } from "./live.js";

describe("a tile's frames reach the wall (plans/scale-tests.md item 6)", () => {
  it("at most STREAM_FPS a second: one too soon waits, a newer one takes its place, the last of a burst goes", async () => {
    const sent: string[] = [];
    const t = frameThrottle((j) => sent.push(j.toString()));
    for (let i = 1; i <= 30; i++) {
      t.push(Buffer.from(`f${i}`));
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 1000 / STREAM_FPS + 20));
    t.stop();
    assert.equal(sent[0], "f1", "the first at once");
    assert.equal(sent.at(-1), "f30", "the last of the burst");
    assert.ok(sent.length <= Math.ceil((300 + 220) / (1000 / STREAM_FPS)) + 1, `${sent.length} frames in about half a second`);
    const before = sent.length;
    t.push(Buffer.from("after stop"));
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(sent.length, before, "nothing after stop");
  });

  it("a read waits for a newer frame, and answers only frames the page does not have", async () => {
    const walls = createWalls();
    const live = walls.open("r1", { tiles: [{ app: "game", journey: "play" }, { app: "game", journey: "pay" }], ramp: 10, hold: 60 });
    const first = await walls.read("r1");
    assert.equal(first.found, true);
    assert.equal(first.live, true);
    assert.deepEqual(first.tiles.map((t) => [t.journey, t.seq, t.frame]), [["play", 0, undefined], ["pay", 0, undefined]]);

    const waiting = walls.read("r1", { seen: [0, 0], wait: 2000 });
    setTimeout(() => live.frame(1, Buffer.from("jpeg")), 50);
    const started = Date.now();
    const got = await waiting;
    assert.ok(Date.now() - started < 1000, "answered when the frame came");
    assert.equal(got.tiles[1]!.frame, `data:image/jpeg;base64,${Buffer.from("jpeg").toString("base64")}`);
    assert.equal(got.tiles[0]!.frame, undefined);

    const same = await walls.read("r1", { seen: [0, 1], wait: 100 });
    assert.equal(same.tiles[1]!.frame, undefined, "a frame the page has is not sent again");

    live.tile(0, { people: 12, p95: 340, errors: { "address.requests": 2 }, state: "playing" });
    live.second({ t: 0, people: 12, calls: 30, p95: 340, errors: 2 });
    live.second({ t: 1, people: 14, calls: 31, p95: 350, errors: 0 });
    const later = await walls.read("r1", { seen: [0, 1], since: 0 });
    assert.deepEqual(later.pulse.map((p) => p.t), [1], "only the seconds after `since`");
    assert.deepEqual([later.tiles[0]!.people, later.tiles[0]!.p95, later.tiles[0]!.errors], [12, 340, { "address.requests": 2 }]);

    live.end({ held: false, stopped: "stopped early: p95 2.0 s for 10 s, over the goal's 1.0 s", walls: [] });
    const ended = await walls.read("r1", { seen: [0, 1], wait: 2000 });
    assert.equal(ended.live, false);
    assert.equal(ended.held, false);
    assert.match(ended.stopped!, /^stopped early/);
    live.frame(0, Buffer.from("late"));
    assert.equal((await walls.read("r1")).tiles[0]!.seq, 0, "no frame after the end");

    assert.equal((await walls.read("nope")).found, false);
  });

  it("keeps the last ENDED_KEPT ended runs' walls", async () => {
    const walls = createWalls();
    for (let i = 0; i < ENDED_KEPT + 2; i++) walls.open(`r${i}`, { tiles: [], ramp: 0, hold: 1 }).end({ held: true, walls: [] });
    assert.equal((await walls.read("r0")).found, false);
    assert.equal((await walls.read("r1")).found, false);
    assert.equal((await walls.read(`r${ENDED_KEPT + 1}`)).found, true);
  });

  it("a page's focus makes its tile focused until it unfocuses, switches or stops reading; each change told", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const walls = createWalls();
    const tiles = [0, 1, 2].map((i) => ({ app: "a", journey: `j${i}` }));
    const live = walls.open("r", { tiles, ramp: 0, hold: 60 });
    const told: string[] = [];
    for (const i of [0, 1, 2]) live.onFocus(i, (on) => told.push(`${i}:${on ? "on" : "off"}`));

    await walls.read("r", { viewer: "a", focus: 1 });
    assert.deepEqual([0, 1, 2].map((i) => live.focused(i)), [false, true, false]);
    await walls.read("r", { viewer: "a", focus: 2 });
    assert.deepEqual(told, ["1:on", "2:on", "1:off"], "switching");
    await walls.read("r", { viewer: "b", focus: 2 });
    await walls.read("r", { viewer: "a" });
    assert.equal(live.focused(2), true, "another page still has it");
    t.mock.timers.tick(VIEWER_GONE_MS + 1);
    live.second({ t: 0, people: 0, calls: 0, p95: 0, errors: 0 });
    assert.equal(live.focused(2), false, "a page that stopped reading holds no focus");
    assert.deepEqual(told, ["1:on", "2:on", "1:off", "2:off"]);
    await walls.read("r", { viewer: "c", focus: 9 });
    assert.deepEqual([0, 1, 2].map((i) => live.focused(i)), [false, false, false], "no such tile");
  });
});
