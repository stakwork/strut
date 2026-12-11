import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createFrameEncoder, type EncodeEnv, type EncodeReply, type EncodeRequest, type WorkerLike } from "./camera-encode";

const size = { width: 160, height: 120 };
const video = { id: "video" } as unknown as HTMLVideoElement;
const jpeg = (s: string) => new Blob([s], { type: "image/jpeg" });
const bitmap = (name: string) => ({ name, width: 160, height: 120, closed: false, close() { this.closed = true; } }) as unknown as ImageBitmap & { closed: boolean; name: string };

/** A worker the test answers by hand, and an environment around it. */
function rig(opts: { worker?: boolean; grab?: boolean | "reject" } = {}) {
  const sent: EncodeRequest[] = [];
  let started = 0;
  const worker: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(m) {
      sent.push(m);
    },
  };
  const drawn: { source: unknown }[] = [];
  const env: EncodeEnv = {
    startWorker: () => {
      started++;
      return opts.worker === false ? null : worker;
    },
    grab: () => {
      if (opts.grab === false) return null;
      if (opts.grab === "reject") return Promise.reject(new Error("no bitmap"));
      return Promise.resolve(bitmap(`frame${sent.length + 1}`));
    },
    draw: (source) => {
      drawn.push({ source });
      return { width: size.width, height: size.height } as never;
    },
    toBlob: async () => jpeg("canvas"),
    mark: () => undefined,
  };
  const reply = (r: EncodeReply) => worker.onmessage!({ data: r });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return { env, worker, sent, drawn, reply, tick, started: () => started };
}

describe("camera encoder", () => {
  it("encodes in the worker, one worker for every shot, replies matched by id", async () => {
    const r = rig();
    const enc = createFrameEncoder(r.env);
    const a = enc.encode(video, size, 0.88);
    const b = enc.encode(video, size, 0.88);
    await r.tick();
    assert.equal(r.sent.length, 2);
    assert.equal(r.started(), 1);
    assert.deepEqual([r.sent[0]!.width, r.sent[0]!.height, r.sent[0]!.quality], [160, 120, 0.88]);
    // Answered out of order: each gets its own.
    r.worker.onmessage!({ data: { id: r.sent[1]!.id, blob: jpeg("second") } });
    r.worker.onmessage!({ data: { id: r.sent[0]!.id, blob: jpeg("first") } });
    assert.equal(await (await a)!.text(), "first");
    assert.equal(await (await b)!.text(), "second");
    assert.equal(r.drawn.length, 0);
  });

  it("hands the bitmap to onFrame before it goes to the worker", async () => {
    const r = rig();
    const enc = createFrameEncoder(r.env);
    const seen: string[] = [];
    const p = enc.encode(video, size, 0.88, (frame) => seen.push(`${(frame as never as { name: string }).name}:${r.sent.length}`));
    await r.tick();
    assert.deepEqual(seen, ["frame1:0"]);
    r.reply({ id: r.sent[0]!.id, blob: jpeg("x") });
    await p;
  });

  it("falls back to a canvas when there is no worker or no createImageBitmap", async () => {
    for (const opts of [{ worker: false }, { grab: false as const }]) {
      const r = rig(opts);
      const frames: number[] = [];
      const blob = await createFrameEncoder(r.env).encode(video, size, 0.88, (_f, w) => frames.push(w));
      assert.equal(await blob!.text(), "canvas");
      assert.equal(r.drawn[0]!.source, video);
      assert.deepEqual(frames, [160]);
    }
  });

  it("falls back, from the video, when the bitmap cannot be grabbed", async () => {
    const r = rig({ grab: "reject" });
    const blob = await createFrameEncoder(r.env).encode(video, size, 0.88);
    assert.equal(await blob!.text(), "canvas");
    assert.equal(r.sent.length, 0);
  });

  it("a worker error does not lose the photo: it is made from the frame sent back", async () => {
    const r = rig();
    const enc = createFrameEncoder(r.env);
    const frames: unknown[] = [];
    const p = enc.encode(video, size, 0.88, (f) => frames.push(f));
    await r.tick();
    const back = bitmap("back");
    r.reply({ id: r.sent[0]!.id, error: "boom", bitmap: back });
    assert.equal(await (await p)!.text(), "canvas");
    assert.equal(r.drawn[0]!.source, back);
    assert.equal(back.closed, true);
    assert.equal(frames.length, 1, "the pile card is drawn once");
  });

  it("a worker that stops answers every shot waiting, from the video, and is not used again", async () => {
    const r = rig();
    const enc = createFrameEncoder(r.env);
    const a = enc.encode(video, size, 0.88);
    const b = enc.encode(video, size, 0.88);
    await r.tick();
    r.worker.onerror!(new Error("load failed"));
    assert.equal(await (await a)!.text(), "canvas");
    assert.equal(await (await b)!.text(), "canvas");
    const c = await enc.encode(video, size, 0.88);
    assert.equal(await c!.text(), "canvas");
    assert.equal(r.sent.length, 2);
  });

  it("a worker that never answers does not hang the shot", async () => {
    const r = rig();
    const blob = await createFrameEncoder(r.env, 20).encode(video, size, 0.88);
    assert.equal(await blob!.text(), "canvas");
  });

  it("a worker that will not start leaves the canvas path", async () => {
    const r = rig();
    r.env.startWorker = () => {
      throw new Error("blocked");
    };
    const blob = await createFrameEncoder(r.env).encode(video, size, 0.88);
    assert.equal(await blob!.text(), "canvas");
  });

  it("resolves null, never rejects, when even the canvas cannot", async () => {
    const r = rig({ worker: false });
    r.env.toBlob = async () => {
      throw new Error("no canvas");
    };
    assert.equal(await createFrameEncoder(r.env).encode(video, size, 0.88), null);
  });
});
