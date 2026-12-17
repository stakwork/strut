import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { StrutFetch } from "../browser/service.js";
import { BLOB_MIN, CallRecorder, callsLine, traceCalls, type RawCall } from "./calls.js";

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

const call = (path: string, id: number, type: string, config: unknown) =>
  new Request(`https://strut.invalid${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "step_run", arguments: { type, config, app: "app:x@v1" } } }) });

describe("a journey play's calls", () => {
  it("logs each step_run the page makes on /mcp and /public/mcp, its time, answer and size, and passes everything else through untouched", async () => {
    let now = 1000;
    const rec = new CallRecorder(() => now);
    const strut = fakeStrut({ "run/launch": { runId: "run-abcdef123456" }, "run/get": { status: "done" } }, { stream: true });
    const page = rec.wrap(strut.fetch, "new-worker", ACTOR);

    assert.equal((await page(new Request("https://strut.invalid/apps/x"), ACTOR)).status, 200);
    now = 1100;
    const launched = await page(call("/mcp", 1, "run/launch", { workflow: "book-isbn-lookup" }), ACTOR);
    assert.match(await launched.text(), /run-abcdef123456/, "the page still reads its answer");
    now = 1300;
    await page(call("/public/mcp", 2, "run/get", { runId: "run-abcdef123456" }), ACTOR);
    await page(call("/mcp", 3, "nope", {}), ACTOR);
    await rec.settle();

    assert.deepEqual(strut.seen, ["/apps/x", "/mcp", "/public/mcp", "/mcp"]);
    assert.deepEqual(rec.calls.map((c) => [c.t, c.as, c.type, c.ok]), [[100, "new-worker", "run/launch", true], [300, "new-worker", "run/get", true], [300, "new-worker", "nope", false]]);
    assert.deepEqual(rec.calls[0]!.answer, { runId: "run-abcdef123456" });
    assert.ok(rec.calls[0]!.bytes > 0);
  });

  it("carries values forward from earlier answers, writes the caller's own id, keeps long values as blobs, and marks what nothing traces", () => {
    const photo = "x".repeat(BLOB_MIN + 1);
    const raw: RawCall[] = [
      { t: 1200, as: "new-worker", actor: ACTOR, type: "run/get", config: { runId: "run-abcdef123456", wait: 5000 }, ms: 2900, ok: true, bytes: 1204 },
      { t: 0, as: "new-worker", actor: ACTOR, type: "run/launch", config: { workflow: "book-isbn-lookup", input: { photo, by: ACTOR, title: "a title the journey types" } }, ms: 140, ok: true, bytes: 64, answer: { runId: "run-abcdef123456" } },
      // Made before the launch answered: the run's id cannot come from it.
      { t: 100, as: "new-worker", actor: ACTOR, type: "run/get", config: { runId: "run-abcdef123456" }, ms: 10, ok: true, bytes: 10 },
      { t: 5000, as: "new-worker", actor: ACTOR, type: "task/get", config: { task: "task-only-the-copy-had", short: "abc" }, ms: 10, ok: true, bytes: 10 },
    ];
    const { calls, blobs } = traceCalls(raw, { app: "book-scanner", version: "v8", journey: "scan-a-book", known: [JSON.stringify({ steps: [{ fill: { label: "Title", value: "a title the journey types" } }] }), 'launch({ workflow: "book-isbn-lookup" })'] });

    assert.deepEqual(calls.calls.map((c) => c.t), [0, 100, 1200, 5000], "in the order they were made");
    const [launch, early, poll, task] = calls.calls;
    const blob = Object.keys(blobs)[0]!;
    assert.equal(blobs[blob], photo);
    assert.deepEqual(launch!.config, { workflow: "book-isbn-lookup", input: { photo: { blob }, by: { person: "actor" }, title: "a title the journey types" } });
    assert.equal(launch!.untraced, undefined);
    assert.deepEqual(early!.untraced, ["runId"]);
    assert.deepEqual(poll!.config, { runId: { from: 0, path: "runId" }, wait: 5000 });
    assert.deepEqual(task!.config, { task: "task-only-the-copy-had", short: "abc" });
    assert.deepEqual(task!.untraced, ["task"]);
    assert.equal(calls.untraced, 2);
    assert.deepEqual({ app: calls.app, version: calls.version, journey: calls.journey }, { app: "book-scanner", version: "v8", journey: "scan-a-book" });
  });

  it("says what a play cost the box in a line", () => {
    assert.equal(callsLine({ count: 42, bytes: 1_200_000 }), "42 calls, 1.2 MB");
    assert.equal(callsLine({ count: 1, bytes: 300 }), "1 call, 1 kB");
  });
});
