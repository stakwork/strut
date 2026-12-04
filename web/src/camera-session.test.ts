import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CAMERA_GRACE_MS, createCameraSession, isPhotoResult, streamSize, type CameraStream, type CameraTrack, type VisibilitySource } from "./camera-session";

type FakeTrack = CameraTrack & { readyState: "live" | "ended"; stopped: number };
type FakeStream = CameraStream & { id: number; tracks: FakeTrack[] };

function makeStream(id: number): FakeStream {
  const track: FakeTrack = {
    readyState: "live",
    stopped: 0,
    stop() {
      this.stopped += 1;
      this.readyState = "ended";
    },
  };
  return { id, tracks: [track], getTracks: () => [track] };
}

function makeFakeClock() {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  return {
    timers,
    setTimeout: ((fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    }),
    clearTimeout: ((id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    }),
    flush() {
      const entries = [...timers.entries()];
      timers.clear();
      for (const [, t] of entries) t.fn();
    },
  };
}

function makeVisibility(initial: "visible" | "hidden" = "visible") {
  const listeners = new Set<() => void>();
  let state = initial;
  const source: VisibilitySource = {
    get visibilityState() {
      return state;
    },
    addEventListener(_type, fn) {
      listeners.add(fn);
    },
    removeEventListener(_type, fn) {
      listeners.delete(fn);
    },
  };
  return {
    source,
    listeners,
    set(next: "visible" | "hidden") {
      state = next;
      for (const fn of [...listeners]) fn();
    },
  };
}

const PHOTO = { name: "photo.jpg", mediaType: "image/jpeg", data: "abc", width: 800, height: 600 };

describe("camera session", () => {
  it("reuses the live MediaStream across consecutive captures with the same facing within the grace period", async () => {
    const clock = makeFakeClock();
    const calls: MediaStreamConstraints[] = [];
    const streams: FakeStream[] = [];
    let closed = 0;

    const session = createCameraSession<FakeStream>({
      getUserMedia: async (c) => {
        calls.push(c);
        const s = makeStream(streams.length + 1);
        streams.push(s);
        return s;
      },
      visibility: null,
      onClose: () => { closed += 1; },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    // Capture #1
    const s1 = await session.acquire("environment", 1600);
    assert.equal(s1?.id, 1);
    assert.equal(calls.length, 1);
    assert.equal(session.liveStream("environment"), s1);

    // Photo #1 resolves → grace timer starts, stream stays live, sheet stays warm
    session.finish(PHOTO);
    assert.equal(streams[0]!.tracks[0]!.stopped, 0);
    assert.equal(closed, 0);
    assert.equal(clock.timers.size, 1);
    assert.equal([...clock.timers.values()][0]!.ms, CAMERA_GRACE_MS);

    // Capture #2 arrives before grace timer expires with the same facing
    const s2 = await session.acquire("environment", 1200);
    assert.equal(s2, s1, "reuses the exact same MediaStream instance");
    assert.equal(calls.length, 1, "does not call getUserMedia a second time");
    assert.equal(clock.timers.size, 0, "cancels the pending grace timer");
    assert.equal(streams[0]!.tracks[0]!.stopped, 0);

    // Photo #2 resolves, then no follow-up capture → grace timer expires and stops all tracks
    session.finish(PHOTO);
    assert.equal(streams[0]!.tracks[0]!.stopped, 0);
    clock.flush();
    assert.equal(streams[0]!.tracks[0]!.stopped, 1);
    assert.equal(closed, 1);
    assert.equal(session.liveStream("environment"), null);
  });

  it("stops the old stream and acquires a new one when facing changes", async () => {
    const clock = makeFakeClock();
    const facings: unknown[] = [];
    const streams: FakeStream[] = [];
    let closed = 0;

    const session = createCameraSession<FakeStream>({
      getUserMedia: async (c) => {
        facings.push((c.video as MediaTrackConstraints).facingMode);
        const s = makeStream(streams.length + 1);
        streams.push(s);
        return s;
      },
      visibility: null,
      onClose: () => { closed += 1; },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    const env = await session.acquire("environment", 1600);
    assert.equal(env?.id, 1);
    session.finish(PHOTO);

    // Next capture switches to front camera
    const user = await session.acquire("user", 1600);
    assert.equal(user?.id, 2);
    assert.deepEqual(facings, ["environment", "user"]);
    assert.equal(streams[0]!.tracks[0]!.stopped, 1, "old stream stopped when facing changed");
    assert.equal(streams[1]!.tracks[0]!.stopped, 0, "new stream stays live");
    assert.equal(closed, 0, "switching facing does not close the sheet");
  });

  it("stops all tracks immediately on cancel and on action tap", async () => {
    const clock = makeFakeClock();
    const streams: FakeStream[] = [];
    let closed = 0;

    const session = createCameraSession<FakeStream>({
      getUserMedia: async () => {
        const s = makeStream(streams.length + 1);
        streams.push(s);
        return s;
      },
      visibility: null,
      onClose: () => { closed += 1; },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    // Cancel
    await session.acquire("environment", 1600);
    session.finish(null);
    assert.equal(streams[0]!.tracks[0]!.stopped, 1);
    assert.equal(clock.timers.size, 0, "no grace timer on cancel");
    assert.equal(closed, 1);

    // Action tap (e.g. "Finish book")
    await session.acquire("environment", 1600);
    session.finish({ action: "finish" });
    assert.equal(streams[1]!.tracks[0]!.stopped, 1);
    assert.equal(clock.timers.size, 0, "no grace timer on action");
    assert.equal(closed, 2);
  });

  it("stops all tracks immediately when visibilitychange becomes hidden (active or parked)", async () => {
    const clock = makeFakeClock();
    const vis = makeVisibility("visible");
    const streams: FakeStream[] = [];
    let closed = 0;

    const session = createCameraSession<FakeStream>({
      getUserMedia: async () => {
        const s = makeStream(streams.length + 1);
        streams.push(s);
        return s;
      },
      visibility: vis.source,
      onClose: () => { closed += 1; },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    // Active capture → hidden
    await session.acquire("environment", 1600);
    vis.set("visible");
    assert.equal(streams[0]!.tracks[0]!.stopped, 0, "visible does not stop stream");
    vis.set("hidden");
    assert.equal(streams[0]!.tracks[0]!.stopped, 1);
    assert.equal(closed, 1);

    // Parked in grace period → hidden
    vis.set("visible");
    await session.acquire("environment", 1600);
    session.finish(PHOTO);
    assert.equal(clock.timers.size, 1);
    vis.set("hidden");
    assert.equal(streams[1]!.tracks[0]!.stopped, 1);
    assert.equal(clock.timers.size, 0);
    assert.equal(closed, 2);
  });

  it("stops all tracks, clears timers, and detaches listeners on dispose (unmount)", async () => {
    const clock = makeFakeClock();
    const vis = makeVisibility("visible");
    const streams: FakeStream[] = [];
    let closed = 0;

    const session = createCameraSession<FakeStream>({
      getUserMedia: async () => {
        const s = makeStream(streams.length + 1);
        streams.push(s);
        return s;
      },
      visibility: vis.source,
      onClose: () => { closed += 1; },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    assert.equal(vis.listeners.size, 1);
    await session.acquire("environment", 1600);
    session.finish(PHOTO);
    assert.equal(clock.timers.size, 1);

    session.dispose();
    assert.equal(streams[0]!.tracks[0]!.stopped, 1);
    assert.equal(clock.timers.size, 0);
    assert.equal(vis.listeners.size, 0, "visibility listener removed on dispose");
    assert.equal(closed, 1);

    // Calling dispose again is a no-op
    session.dispose();
    assert.equal(closed, 1);
  });

  it("re-acquires a fresh stream if the existing stream's tracks ended externally", async () => {
    const streams: FakeStream[] = [];
    const session = createCameraSession<FakeStream>({
      getUserMedia: async () => {
        const s = makeStream(streams.length + 1);
        streams.push(s);
        return s;
      },
      visibility: null,
    });

    const s1 = await session.acquire("environment", 1600);
    assert.equal(s1?.id, 1);
    // Simulate OS revoking/ending the camera track
    s1!.tracks[0]!.readyState = "ended";
    assert.equal(session.liveStream("environment"), null);

    const s2 = await session.acquire("environment", 1600);
    assert.equal(s2?.id, 2);
    assert.equal(streams.length, 2);
    session.dispose();
  });

  it("stops an in-flight getUserMedia stream if cancelled or disposed before it resolves", async () => {
    let resolveMedia!: (s: FakeStream) => void;
    const session = createCameraSession<FakeStream>({
      getUserMedia: () => new Promise<FakeStream>((r) => { resolveMedia = r; }),
      visibility: null,
    });

    const pending = session.acquire("environment", 1600);
    session.finish(null);

    const late = makeStream(1);
    resolveMedia(late);
    const result = await pending;
    assert.equal(result, null);
    assert.equal(late.tracks[0]!.stopped, 1, "late-arriving stream is stopped immediately");
  });

  it("deduplicates concurrent acquire calls for the same facing and recovers after errors", async () => {
    let calls = 0;
    let shouldFail = true;
    const session = createCameraSession<FakeStream>({
      getUserMedia: async () => {
        calls += 1;
        if (shouldFail) throw new Error("Permission denied");
        return makeStream(calls);
      },
      visibility: null,
    });

    await assert.rejects(session.acquire("environment", 1600), /Permission denied/);
    shouldFail = false;

    const [a, b] = await Promise.all([
      session.acquire("environment", 1600),
      session.acquire("environment", 1600),
    ]);
    assert.equal(a, b);
    assert.equal(calls, 2, "concurrent calls share one getUserMedia request");
    session.dispose();
  });

  it("clamps streamSize and distinguishes photo results from cancel/action", () => {
    assert.deepEqual(streamSize(200), { width: { ideal: 640 }, height: { ideal: 640 } });
    assert.deepEqual(streamSize(1600), { width: { ideal: 1600 }, height: { ideal: 1600 } });
    assert.deepEqual(streamSize(4096), { width: { ideal: 1920 }, height: { ideal: 1920 } });
    assert.equal(isPhotoResult(PHOTO), true);
    assert.equal(isPhotoResult(null), false);
    assert.equal(isPhotoResult({ action: "finish" }), false);
  });
});
