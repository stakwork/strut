import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StrutFetch } from "../browser/service.js";
import { BLOB_MIN, CALLS_FILE, CallRecorder, appName, callsLine, traceCalls, type JourneyCalls, type RawCall } from "./calls.js";
import type { Journey } from "./journey.js";
import { keepCalls } from "./runner.js";

const ACTOR = "p256:new-worker-0123456789";

/** A strut that answers `step_run` by type, as JSON or as an event stream. */
function fakeStrut(answers: Record<string, unknown>, o: { stream?: boolean } = {}): { fetch: StrutFetch; seen: string[] } {
  const seen: string[] = [];
  const fetch: StrutFetch = async (req) => {
    seen.push(new URL(req.url).pathname);
    if (req.method !== "POST") return new Response("<html></html>", { headers: { "content-type": "text/html" } });
    const msg = (await req.json()) as { id: number; params: { arguments: { type: string } } };
    const type = msg.params.arguments.type;
    const result = type in answers ? { content: [{ type: "text", text: JSON.stringify(answers[type]) }] } : { isError: true, content: [{ type: "text", text: "no such step" }] };
    const body = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
    return o.stream
      ? new Response(`event: message\ndata: ${body}\n\n`, { headers: { "content-type": "text/event-stream" } })
      : new Response(body, { headers: { "content-type": "application/json" } });
  };
  return { fetch, seen };
}

const rpc = (id: number, type: string, config: unknown, extra: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "step_run", arguments: { type, config, app: "app:book-scanner@v8.c2lnbmVk", ...extra } } });
const post = (path: string, body: unknown) => new Request(`https://strut.invalid${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const call = (path: string, id: number, type: string, config: unknown, extra?: Record<string, unknown>) => post(path, rpc(id, type, config, extra));

describe("a journey play's calls", () => {
  it("logs each step_run the page makes on /mcp and /public/mcp, its app, input, time from the page's open, answer and size, and passes everything else through untouched", async () => {
    let now = 1000;
    const rec = new CallRecorder(() => now);
    const strut = fakeStrut({ "run/launch": { runId: "run-abcdef123456" }, "run/get": { status: "done" } }, { stream: true });
    const page = rec.wrap(strut.fetch, "new-worker", ACTOR);
    // The copy took its time to boot: the clock starts when the page opens.
    now = 10_000;
    rec.start();
    rec.start();

    assert.equal((await page(new Request("https://strut.invalid/apps/x"), ACTOR)).status, 200);
    now = 10_100;
    const launched = await page(call("/mcp", 1, "run/launch", { workflow: "book-isbn-lookup", input: "{{ input.photo }}" }, { input: { photo: "cover" } }), ACTOR);
    assert.match(await launched.text(), /run-abcdef123456/, "the page still reads its answer");
    now = 10_300;
    await page(call("/public/mcp", 2, "run/get", { runId: "run-abcdef123456" }), ACTOR);
    await page(call("/mcp", 3, "nope", {}), ACTOR);
    await rec.settle();

    assert.deepEqual(strut.seen, ["/apps/x", "/mcp", "/public/mcp", "/mcp"]);
    assert.deepEqual(rec.calls.map((c) => [c.t, c.as, c.app, c.public ?? false, c.type, c.ok]), [
      [100, "new-worker", "book-scanner", false, "run/launch", true],
      [300, "new-worker", "book-scanner", true, "run/get", true],
      [300, "new-worker", "book-scanner", false, "nope", false],
    ]);
    assert.deepEqual(rec.calls[0]!.input, { photo: "cover" });
    assert.deepEqual(rec.calls[0]!.answer, { runId: "run-abcdef123456" });
    assert.ok(rec.calls[0]!.bytes > 0);
  });

  it("gives each call of a batch its own answer's size, not the whole body's", async () => {
    const rec = new CallRecorder();
    rec.start();
    const fetch: StrutFetch = async (req) => {
      const msgs = (await req.json()) as Array<{ id: number }>;
      const out = msgs.map((m) => ({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ n: m.id, pad: "y".repeat(m.id * 100) }) }] } }));
      return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
    };
    await rec.wrap(fetch, "worker", ACTOR)(post("/mcp", [rpc(1, "a/one", {}), rpc(2, "a/two", {})]), ACTOR);
    await rec.settle();
    const [one, two] = rec.calls;
    assert.ok(one!.bytes > 100 && one!.bytes < 300, String(one!.bytes));
    assert.ok(two!.bytes > 200 && two!.bytes < 400, String(two!.bytes));
  });

  it("names a page's app from its identity, and a host's as it is", () => {
    assert.equal(appName("app:book-scanner@v8.c2lnbmVk"), "book-scanner");
    assert.equal(appName("app:acme/voxel@preview-0123456789ab."), "acme/voxel");
    assert.equal(appName("strut/workers"), "strut/workers");
  });

  it("carries values forward from earlier answers, writes the caller's own id, keeps long values as blobs, and marks what nothing traces", () => {
    const photo = "x".repeat(BLOB_MIN + 1);
    const raw: RawCall[] = [
      { t: 1200, as: "new-worker", actor: ACTOR, app: "book-scanner", type: "run/get", config: { runId: "run-abcdef123456", wait: 5000 }, ms: 2900, ok: true, bytes: 1204 },
      { t: 0, as: "new-worker", actor: ACTOR, app: "book-scanner", type: "run/launch", config: { workflow: "book-isbn-lookup", input: { photo, by: ACTOR, title: "a title the journey types" } }, ms: 140, ok: true, bytes: 64, answer: { runId: "run-abcdef123456" } },
      // Made before the launch answered: the run's id cannot come from it.
      { t: 100, as: "new-worker", actor: ACTOR, app: "book-scanner", public: true, type: "run/get", config: { runId: "run-abcdef123456" }, ms: 10, ok: true, bytes: 10 },
      { t: 5000, as: "new-worker", actor: ACTOR, app: "book-tasks", type: "task/get", config: { task: "{{ input.task }}", short: "abc" }, input: { task: "task-only-the-copy-had", run: "run-abcdef123456" }, ms: 10, ok: true, bytes: 10 },
    ];
    const { calls, blobs } = traceCalls(raw, { app: "book-scanner", version: "v8", journey: "scan-a-book", known: [JSON.stringify({ steps: [{ fill: { label: "Title", value: "a title the journey types" } }] }), 'launch({ workflow: "book-isbn-lookup" }); get({ task: "{{ input.task }}" })'] });

    assert.deepEqual(calls.calls.map((c) => c.t), [0, 100, 1200, 5000], "in the order they were made");
    const [launch, early, poll, task] = calls.calls;
    const blob = Object.keys(blobs)[0]!;
    assert.equal(blobs[blob], photo);
    assert.deepEqual(launch!.config, { workflow: "book-isbn-lookup", input: { photo: { blob }, by: { person: "actor" }, title: "a title the journey types" } });
    assert.equal(launch!.untraced, undefined);
    assert.deepEqual([launch!.app, early!.app, early!.public, task!.app], ["book-scanner", "book-scanner", true, "book-tasks"]);
    assert.deepEqual(early!.untraced, ["config.runId"]);
    assert.deepEqual(poll!.config, { runId: { from: 0, path: "runId" }, wait: 5000 });
    assert.deepEqual(task!.config, { task: "{{ input.task }}", short: "abc" });
    assert.deepEqual(task!.input, { task: "task-only-the-copy-had", run: { from: 0, path: "runId" } });
    assert.deepEqual(task!.untraced, ["input.task"]);
    assert.equal(calls.untraced, 2);
    assert.deepEqual({ app: calls.app, version: calls.version, journey: calls.journey }, { app: "book-scanner", version: "v8", journey: "scan-a-book" });
    assert.equal(calls.recordedOn, "copy", "a play on a throwaway copy says so");
  });

  it("says what a play cost the box in a line", () => {
    assert.equal(callsLine({ count: 42, bytes: 1_200_000 }), "42 calls, 1.2 MB");
    assert.equal(callsLine({ count: 1, bytes: 300 }), "1 call, 1 kB");
  });
});

describe("keeping a play's calls never changes its verdict", () => {
  const journey = { name: "scan-a-book" } as Journey;
  const o = { app: "book-scanner", journey, dir: join(tmpdir(), "no-such-app-dir") };
  /** A recorder that logged one answered launch. */
  const launched = async (rec = new CallRecorder()) => {
    const strut = fakeStrut({ "run/launch": { runId: "run-abcdef123456" } });
    await rec.wrap(strut.fetch, "new-worker", ACTOR)(call("/mcp", 1, "run/launch", { workflow: "book-isbn-lookup" }), ACTOR);
    return rec;
  };

  it("a file it cannot write leaves the play with no calls, said in the log, and no throw", async (t) => {
    const warn = t.mock.method(console, "warn", () => undefined);
    const kept = await keepCalls(
      {
        addFile: async () => {
          throw new Error("no space left on device");
        },
      },
      await launched(),
      o,
    );
    assert.equal(kept, undefined);
    assert.match(warn.mock.calls.map((c) => c.arguments.join(" ")).join("\n"), /book-scanner\/scan-a-book: its calls were not kept: no space left on device/);
  });

  it("waits for an answer still coming only so long, and keeps the calls that were answered", async () => {
    const rec = await launched();
    // An answer that never ends: a step still running when the play is over.
    const stuck: StrutFetch = async () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode("event: message\n")) }), { headers: { "content-type": "text/event-stream" } });
    await rec.wrap(stuck, "new-worker", ACTOR)(call("/mcp", 2, "run/get", { runId: "run-abcdef123456", wait: 5000 }), ACTOR);
    const files: Record<string, string> = {};
    const kept = await keepCalls(
      {
        addFile: async (name, text) => {
          files[name] = text;
          return `/artifacts/run-1/walkthrough/${name}`;
        },
      },
      rec,
      o,
      50,
    );
    assert.equal(kept?.count, 1);
    assert.deepEqual((JSON.parse(files[CALLS_FILE]!) as JourneyCalls).calls.map((c) => c.type), ["run/launch"]);
  });
});
