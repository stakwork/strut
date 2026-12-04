import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCameraHolder, type HeldTrack } from "./camera-stream";

/** A camera that counts how often it was asked, with timers run by hand. */
function rig() {
  const asked: MediaStreamConstraints[] = [];
  const tracks: (HeldTrack & { stopped: boolean })[] = [];
  const timers = new Map<number, () => void>();
  let n = 0;
  const holder = createCameraHolder({
    getUserMedia: async (c) => {
      asked.push(c);
      const t = {
        enabled: true,
        stopped: false,
        get readyState() { return this.stopped ? "ended" : "live"; },
        stop() { this.stopped = true; },
      };
      tracks.push(t);
      return { getTracks: () => [t] };
    },
    idleMs: 1000,
    setTimer: (fn) => (timers.set(++n, fn), n),
    clearTimer: (t) => timers.delete(t as number),
  });
  const idle = () => [...timers.values()].forEach((fn) => fn());
  return { holder, asked, tracks, timers, idle };
}

const C = { video: true };

describe("the host's camera stream", () => {
  it("asks the browser once for photo after photo: a closed sheet disables the tracks, the next enables them", async () => {
    const { holder, asked, tracks } = rig();
    for (let page = 0; page < 5; page++) {
      const hold = holder.hold("environment:1600", C);
      await hold.stream;
      assert.equal(tracks[0]!.enabled, true, "on while a sheet holds it");
      hold.release();
      assert.equal(tracks[0]!.enabled, false, "off (the light out) with no sheet");
      assert.equal(tracks[0]!.stopped, false, "but kept");
    }
    assert.equal(asked.length, 1);
  });

  it("stops the tracks once idle, and asks again after", async () => {
    const { holder, asked, tracks, idle } = rig();
    const a = holder.hold("environment:1600", C);
    await a.stream;
    a.release();
    idle();
    assert.equal(tracks[0]!.stopped, true);
    await holder.hold("environment:1600", C).stream;
    assert.equal(asked.length, 2);
  });

  it("never stops for idleness while a sheet is open, and a second release does nothing", async () => {
    const { holder, tracks, timers } = rig();
    const a = holder.hold("environment:1600", C);
    await a.stream;
    assert.equal(timers.size, 0);
    a.release();
    a.release();
    const b = holder.hold("environment:1600", C);
    await b.stream;
    assert.equal(timers.size, 0, "the idle stop is cancelled");
    assert.equal(tracks[0]!.enabled, true);
  });

  it("another facing stops the held stream and asks for its own", async () => {
    const { holder, asked, tracks } = rig();
    const a = holder.hold("environment:1600", C);
    await a.stream;
    a.release();
    await holder.hold("user:1600", C).stream;
    assert.equal(asked.length, 2);
    assert.equal(tracks[0]!.stopped, true);
    assert.equal(tracks[1]!.enabled, true);
  });

  it("a stream that ended (the system took the camera) is asked for again", async () => {
    const { holder, asked, tracks } = rig();
    const a = holder.hold("environment:1600", C);
    await a.stream;
    a.release();
    tracks[0]!.stop();
    await holder.hold("environment:1600", C).stream;
    assert.equal(asked.length, 2);
  });

  it("a sheet closed before the camera answered leaves it disabled and timed", async () => {
    const { holder, tracks, timers } = rig();
    const a = holder.hold("environment:1600", C);
    a.release();
    await a.stream;
    assert.equal(tracks[0]!.enabled, false);
    assert.equal(timers.size, 1);
  });

  it("stop() leaves an open sheet's stream alone unless forced", async () => {
    const { holder, tracks } = rig();
    const a = holder.hold("environment:1600", C);
    await a.stream;
    holder.stop();
    assert.equal(tracks[0]!.stopped, false);
    holder.stop(true);
    assert.equal(tracks[0]!.stopped, true);
  });

  it("a refused camera is asked for again next time", async () => {
    let calls = 0;
    const holder = createCameraHolder({
      getUserMedia: async () => {
        calls++;
        throw new Error("NotAllowedError");
      },
    });
    await assert.rejects(holder.hold("environment:1600", C).stream);
    await assert.rejects(holder.hold("environment:1600", C).stream);
    assert.equal(calls, 2);
  });
});
