import { after, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { countReads } from "../test-util/count-reads.js";
import { APP_CALL_LOG, APP_MONITOR_LIMITS as L, USAGE_DIR, VISITOR_CRASH_CHARS, VISITOR_CRASH_MESSAGES, createAppMonitor, type AppCall, type AppMonitor, type AppMonitorOptions } from "./monitor.js";

/**
 * The app monitor (src/apps/monitor.ts): the counts per minute, hour and
 * type, and the five warnings — each on the version that caused it, a
 * burst per (viewer, type), counted once per window and kept a day; then
 * the files under each app's `.usage/` that carry it all across a restart.
 */

const T0 = Date.UTC(2026, 9, 23, 12, 0, 0);

function setup(opts: AppMonitorOptions = {}) {
  let at = T0;
  const monitor = createAppMonitor({ now: () => at, flushEveryMs: 0, ...opts });
  const call = (over: Partial<AppCall> = {}) =>
    monitor.record({ app: "dash", version: "v1", type: "run/get", config: {}, viewer: "ann", status: "ok", ms: 5, bytes: 100, ...over });
  return { monitor, call, tick: (ms: number) => (at += ms), at: () => at };
}

describe("app monitor", () => {
  it("counts calls, failures, bytes and time — per minute for the hour, by type for the day", () => {
    const { monitor, call, tick } = setup();
    call();
    call({ type: "run/list", bytes: 300 });
    call({ status: "refused", bytes: 0, error: "not granted" });
    tick(5 * 60_000);
    call({ type: "run/list", status: "error", bytes: 0, ms: 20 });
    const r = monitor.report("dash");
    assert.deepEqual(r.hour, { calls: 4, errors: 2, bytes: 400, ms: 35 });
    assert.deepEqual(r.day, r.hour);
    assert.equal(r.minutes.length, 60);
    assert.equal(r.minutes[59]!.calls, 1, "this minute");
    assert.equal(r.minutes[54]!.calls, 3, "five minutes ago");
    assert.deepEqual(r.types.map((t) => [t.type, t.calls, t.errors]), [["run/get", 2, 1], ["run/list", 2, 1]]);
    assert.deepEqual(r.warnings, []);
    assert.ok(r.lastCallAt && r.since);
    // An hour on, the minutes have rolled off; the day still has them.
    tick(60 * 60_000);
    const later = monitor.report("dash");
    assert.equal(later.hour.calls, 0);
    assert.equal(later.day.calls, 4);
    // An app never called reports empty counts.
    assert.equal(monitor.report("ghost").day.calls, 0);
  });

  it("fanout: one page calling one type for many configs in a burst — not many pages, not one config", () => {
    const { monitor, call, tick } = setup();
    // Thirty viewers each opening the same run: no loop.
    for (let i = 0; i < 60; i++) call({ viewer: `v${i}`, config: { runId: String(i) } });
    // One viewer polling one run 60 times: not a fan-out.
    for (let i = 0; i < 60; i++) call({ config: { runId: "same" } });
    assert.equal(monitor.warningCount("dash", "v1"), 0);
    tick(10_000);
    // One page, one call per item.
    for (let i = 0; i < 80; i++) call({ type: "run/events", config: { workflow: "w", runId: String(i) } });
    const [w] = monitor.report("dash").warnings;
    assert.equal(w?.kind, "fanout");
    assert.equal(w?.type, "run/events");
    assert.equal(w?.peak, 80, "the peak follows the burst past the threshold");
    assert.equal(w?.distinct, 80);
    assert.equal(w?.times, 1, "one window");
    assert.match(w!.message, /run\/events called 80 times in 10 s from one page, with 80 different configs/);
    assert.match(w!.fix, /one call/);
    assert.equal(w?.example, JSON.stringify({ workflow: "w", runId: "79" }));
    // The next window fires again: times counts windows.
    tick(10_000);
    for (let i = 0; i < L.fanout.calls; i++) call({ type: "run/events", config: { runId: String(i) } });
    assert.equal(monitor.report("dash").warnings[0]!.times, 2);
    assert.equal(monitor.warningCount("dash", "v1"), 1, "one warning, seen twice");
  });

  it("repeat: the same call faster than any view needs; the kit's 2 s poll is fine", () => {
    const { monitor, call, tick } = setup();
    for (let i = 0; i < 30; i++) {
      call({ config: { runId: "1" } });
      tick(2_000);
    }
    assert.equal(monitor.warningCount("dash", "v1"), 0, "a live hook's poll");
    for (let i = 0; i < L.repeat.calls; i++) call({ config: { runId: "1" } });
    const [w] = monitor.report("dash").warnings;
    assert.equal(w?.kind, "repeat");
    assert.equal(w?.peak, L.repeat.calls);
    assert.match(w!.message, /the same run\/get call, config and all, 120 times in a minute/);
  });

  it("volume and bytes: the version's calls whoever made them, by minute and by hour", () => {
    const { monitor, call, tick } = setup();
    for (let i = 0; i < L.volume.minute; i++) call({ viewer: `v${i % 50}`, config: { i: i % 7 }, bytes: 100 * 1024 });
    const kinds = monitor.report("dash").warnings.map((w) => `${w.kind}:${w.window}`).sort();
    assert.deepEqual(kinds, ["bytes:1m", "volume:1m"]);
    const bytes = monitor.report("dash").warnings.find((w) => w.kind === "bytes")!;
    assert.ok(bytes.peak >= L.bytes.minute);
    assert.match(bytes.message, /MB of results in a minute/);
    // Spread over the hour, under the minute's rule, the hour's catches it.
    const { monitor: m2, call: c2, tick: t2 } = setup();
    for (let i = 0; i < L.volume.hour; i++) {
      c2({ viewer: `v${i % 9}`, config: { i: i % 5 } });
      if (i % 100 === 99) t2(60_000);
    }
    assert.deepEqual(m2.report("dash").warnings.map((w) => `${w.kind}:${w.window}`), ["volume:1h"]);
    assert.match(m2.report("dash").warnings[0]!.message, /5000 calls in an hour/);
    void tick;
  });

  it("volume for a worker's steps: per viewer, not per version (plans/human-steps.md §5.2)", () => {
    const perViewer = (type: string) => type.startsWith("acme/work/");
    const { monitor, call } = setup({ perViewer });
    // Six hundred workers each asking once: a busy app, no warning.
    for (let i = 0; i < L.volume.minute; i++) call({ type: "acme/work/next", viewer: `w${i}`, config: { wait: 25 } });
    assert.deepEqual(monitor.report("dash").warnings, []);
    assert.equal(monitor.report("dash").types.find((t) => t.type === "acme/work/next")?.calls, L.volume.minute, "still counted");
    // One worker in a loop: a warning, on the worker steps per viewer.
    for (let i = 0; i < L.volume.minute; i++) call({ type: i % 2 ? "acme/work/me" : "acme/work/file", viewer: "loop", config: { i: i % 3 } });
    const vol = monitor.report("dash").warnings.filter((w) => w.kind === "volume");
    assert.deepEqual(vol.map((w) => [w.window, w.perViewer, w.peak]), [["1m", true, L.volume.minute]]);
    assert.match(vol[0]!.message, /one viewer made 600 worker calls in a minute/);
    assert.match(vol[0]!.fix, /useTask/);
    // The version's own count holds the other steps alone.
    for (let i = 0; i < L.volume.minute - 1; i++) call({ viewer: `v${i % 50}`, config: { i: i % 7 } });
    assert.equal(monitor.report("dash").warnings.filter((w) => w.kind === "volume" && !w.perViewer).length, 0);
    call({ viewer: "v1" });
    assert.equal(monitor.report("dash").warnings.filter((w) => w.kind === "volume" && !w.perViewer).length, 1);
  });

  it("failing: one call failing over and over, with its last error", () => {
    const { monitor, call } = setup();
    for (let i = 0; i < L.failing.calls; i++) call({ type: "graph/create-node", status: "refused", bytes: 0, error: `step_run refused: a graph write on "Concept" is refused (${i})`, config: { node_type: "Concept" } });
    const [w] = monitor.report("dash").warnings;
    assert.equal(w?.kind, "failing");
    assert.equal(w?.type, "graph/create-node");
    assert.match(w!.error!, /\(19\)$/);
    assert.match(w!.message, /graph\/create-node failed 20 times in a minute: step_run refused/);
    assert.equal(w?.example, JSON.stringify({ node_type: "Concept" }));
  });

  it("a warning belongs to its version and is kept a day; a deleted app is forgotten", () => {
    const { monitor, call, tick } = setup();
    for (let i = 0; i < L.fanout.calls; i++) call({ config: { runId: String(i) } });
    assert.equal(monitor.warningCount("dash", "v1"), 1);
    assert.equal(monitor.warningCount("dash", "v2"), 0, "the fix starts clean");
    tick(23 * 60 * 60_000);
    assert.equal(monitor.warningCount("dash", "v1"), 1);
    tick(60 * 60_000 + 1);
    assert.equal(monitor.warningCount("dash", "v1"), 0, "older than a day");
    assert.deepEqual(monitor.report("dash").warnings, []);
    call();
    monitor.forget("dash");
    assert.equal(monitor.report("dash").day.calls, 0);
    // The brief is the report without its series.
    assert.equal("minutes" in monitor.brief("dash"), false);
  });
});

describe("app monitor — the call log (plans/app-calls.md)", () => {
  it("logs each call for its viewer, oldest first by start: its time, strut's time before it, its error and config cut", () => {
    const { monitor, call, tick } = setup();
    call({ type: "sqlite/query", config: { sql: "select 1" }, ms: 40, doorMs: 3 });
    tick(12_000);
    call({ type: "run/list", config: { workflow: "w", note: "x".repeat(500) }, status: "error", error: "e".repeat(900), ms: 11_800 });
    call({ viewer: "bob", type: "app/report-error", config: { message: "boom" } });
    call({ viewer: undefined, config: {} });
    const ann = monitor.calls("dash", "ann");
    // Started at T0 - 40 and T0 + 200: a 240 ms gap, then 11.8 s in the step.
    assert.deepEqual(ann.calls.map((c) => [c.type, c.t, c.ms, c.doorMs]), [["sqlite/query", 0, 40, 3], ["run/list", 240, 11_800, undefined]]);
    assert.equal(ann.calls[0]!.at, new Date(T0 - 40).toISOString(), "at is when the step started");
    assert.equal(ann.calls[0]!.config, '{"sql":"select 1"}');
    assert.equal(ann.calls[1]!.config!.length, 201, "cut to 200 chars and an ellipsis");
    assert.equal(ann.calls[1]!.error!.length, 501);
    assert.equal(ann.calls[1]!.status, "error");
    assert.equal(ann.more, undefined);
    assert.deepEqual(monitor.calls("dash", "bob").calls.map((c) => [c.type, c.config]), [["app/report-error", '{"message":"boom"}']], "the page's errors are in it, in place");
    assert.deepEqual(monitor.calls("dash", undefined).calls.map((c) => c.config), [undefined], "no viewer: the calls made with none; an empty config left out");
    assert.deepEqual(monitor.calls("other", "ann").calls, []);
  });

  it("a file in a config is its size, in the log and in a warning's example; the same call still tells two photos apart", () => {
    const { monitor, call } = setup();
    const photo = (fill: number, bytes: number) => Buffer.alloc(bytes, fill).toString("base64");
    const save = (data: string) => call({ type: "acme/work/save", config: { lease: "l1", add: [{ name: "page.jpg", data }], answer: { note: "n".repeat(300) } } });
    save(photo(1, 450_000));
    const shown = `{"lease":"l1","add":[{"name":"page.jpg","data":"[586 KB]"}],"answer":{"note":"${"n".repeat(300)}"}}`;
    assert.equal(monitor.calls("dash", "ann").calls[0]!.config, `${shown.slice(0, APP_CALL_LOG.configChars)}…`, "a photo as its size; a short text as it is");
    // 120 different photos of one size: no repeat. 120 of one: a repeat.
    for (let i = 0; i < L.repeat.calls; i++) save(photo(i, 15_000));
    let r = monitor.report("dash");
    assert.equal(r.warnings.find((w) => w.kind === "repeat"), undefined);
    assert.match(r.warnings.find((w) => w.kind === "fanout")!.example!, /"data":"\[20 KB\]"/);
    for (let i = 0; i < L.repeat.calls; i++) save(photo(200, 15_000));
    r = monitor.report("dash");
    assert.equal(r.warnings.find((w) => w.kind === "repeat")?.peak, L.repeat.calls);
  });

  it("holds the excerpt it shows, never the call behind it: a hundred camera pages are not 60 MB (2026-12-12)", () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const { monitor, call } = setup();
    // MB still held after a hundred calls, ten each from ten workers (so no
    // rule fires), each config made here and dropped at once.
    const held = (config: (i: number) => unknown) => {
      gc();
      const before = process.memoryUsage().heapUsed;
      for (let i = 0; i < 100; i++) call({ viewer: `w${i % 10}`, type: "acme/work/save", config: config(i) });
      gc();
      return (process.memoryUsage().heapUsed - before) / 1024 / 1024;
    };
    // A camera page, as the kit sends it: 600 KB of base64.
    const photos = held((i) => ({ lease: `l${i}`, add: [{ name: "page.jpg", data: Buffer.alloc(450_000, i % 251).toString("base64") }] }));
    assert.ok(photos < 5, `a hundred photos held ${photos.toFixed(1)} MB`);
    // 200 KB of text with no file in it: in the text whole, and still not kept.
    const lists = held((i) => ({ lease: `l${i}`, ids: Array.from({ length: 20_000 }, (_, j) => `${i}-${j}`) }));
    assert.ok(lists < 5, `a hundred long configs held ${lists.toFixed(1)} MB`);
    assert.equal(monitor.calls("dash", "w0").calls.length, 20, "and every call is in the log");
  });

  it("since and limit; an hour, 1000 calls a viewer and 50 viewers an app; an anonymous visitor's never; a deleted app's gone; the counts as before", () => {
    const { monitor, call, tick, at } = setup();
    for (let i = 0; i < 5; i++) {
      call({ config: { i } });
      tick(1000);
    }
    const since = new Date(at() - 2500).toISOString();
    assert.deepEqual(monitor.calls("dash", "ann", { since }).calls.map((c) => c.config), ['{"i":3}', '{"i":4}']);
    const last2 = monitor.calls("dash", "ann", { limit: 2 });
    assert.deepEqual([last2.calls.map((c) => c.config), last2.more], [['{"i":3}', '{"i":4}'], 3]);
    tick(60 * 60_000);
    assert.deepEqual(monitor.calls("dash", "ann").calls, [], "older than an hour");
    for (let i = 0; i < APP_CALL_LOG.perViewer + 5; i++) call({ config: { i } });
    const full = monitor.calls("dash", "ann", { limit: APP_CALL_LOG.perViewer });
    assert.deepEqual([full.calls.length, full.calls[0]!.config], [APP_CALL_LOG.perViewer, '{"i":5}']);
    for (let v = 0; v < APP_CALL_LOG.viewers; v++) call({ viewer: `v${v}` });
    assert.deepEqual(monitor.calls("dash", "ann").calls, [], "the viewer seen least recently went first");
    assert.equal(monitor.calls("dash", "v0").calls.length, 1);
    call({ viewer: "slow", ms: 2 * 60 * 60_000 });
    assert.deepEqual(monitor.calls("dash", "slow").calls, [], "a call that started over an hour ago is past the log, and breaks nothing");
    call({ viewer: "visitor 1.2.3.4", log: false });
    assert.deepEqual(monitor.calls("dash", "visitor 1.2.3.4").calls, []);
    assert.equal(monitor.report("dash").hour.calls, APP_CALL_LOG.perViewer + 5 + APP_CALL_LOG.viewers + 2, "counted as before, the slow call and the visitor too");
    assert.equal(monitor.calls("dash", "v49").calls.length, 1);
    monitor.forget("dash");
    assert.deepEqual(monitor.calls("dash", "v49").calls, []);
  });
});

describe("app monitor — kept on disk", () => {
  const roots: string[] = [];
  const fresh = async () => {
    const root = await mkdtemp(join(tmpdir(), "strut-usage-"));
    roots.push(root);
    return root;
  };
  after(async () => {
    for (const r of roots) await rm(r, { recursive: true, force: true });
  });
  /** A second monitor over the same files and the same clock: a restart. */
  const restart = (root: string, at: () => number) => createAppMonitor({ root, now: at, flushEveryMs: 0 });
  const waitFor = async (check: () => Promise<boolean>) => {
    for (let i = 0; i < 200; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail("timed out");
  };

  it("a restart reads the last day back: the counts, the minutes, the types, the warnings", async () => {
    const root = await fresh();
    const { monitor, call, tick, at } = setup({ root });
    call();
    call({ type: "run/list", status: "error", bytes: 0, error: "nope" });
    tick(3 * 60_000);
    for (let i = 0; i < 60; i++) call({ type: "run/events", config: { runId: String(i) } });
    const before = monitor.report("dash");
    assert.equal(before.warnings[0]?.kind, "fanout");
    await monitor.close();
    const after = restart(root, at).report("dash");
    assert.deepEqual(after, before);
    assert.equal(restart(root, at).warningCount("dash", "v1"), 1, "the dot survives too");
  });

  it("a crash loses only what was not written yet — and a warning is written the moment it fires", async () => {
    const root = await fresh();
    const { monitor, call, at } = setup({ root });
    for (let i = 0; i < 10; i++) call();
    await monitor.flush();
    // Unwritten: the counts of the burst. Written at once: its warning.
    for (let i = 0; i < 60; i++) call({ type: "run/events", config: { runId: String(i) } });
    const file = join(root, "dash", USAGE_DIR, "2026-10-23.jsonl");
    await waitFor(async () => (await readFile(file, "utf8")).includes('"warning"'));
    const after = restart(root, at).report("dash");
    assert.equal(after.day.calls, 10, "the counts since the last write are gone");
    assert.deepEqual(after.warnings.map((w) => [w.kind, w.type, w.version]), [["fanout", "run/events", "v1"]]);
    // A line cut off by the crash is skipped.
    await appendFile(file, '{"at":"2026-10-23T12:00:00.000Z","vers');
    assert.equal(restart(root, at).report("dash").day.calls, 10);
  });

  it("the hour's volume goes on across a restart, and a warning already fired in the window is not counted twice", async () => {
    const root = await fresh();
    const a = setup({ root });
    for (let i = 0; i < 3_000; i++) {
      a.call({ viewer: `v${i % 9}`, config: { i: i % 5 } });
      if (i % 100 === 99) a.tick(60_000);
    }
    await a.monitor.close();
    let at = a.at();
    const b = createAppMonitor({ root, now: () => at, flushEveryMs: 0 });
    const call = (i: number) => b.record({ app: "dash", version: "v1", type: "run/get", config: { i: i % 5 }, viewer: `v${i % 9}`, status: "ok", ms: 1, bytes: 10 });
    for (let i = 0; i < 2_000; i++) {
      call(i);
      if (i % 100 === 99) at += 60_000;
    }
    const vol = b.report("dash").warnings.find((w) => w.kind === "volume" && w.window === "1h");
    assert.ok(vol, "3 000 before the restart + 2 000 after");
    assert.equal(vol.peak, 5_000);
    assert.equal(vol.times, 1);
    await b.close();
    const c = createAppMonitor({ root, now: () => at, flushEveryMs: 0 });
    c.record({ app: "dash", version: "v1", type: "run/get", config: {}, viewer: "v0", status: "ok", ms: 1, bytes: 10 });
    assert.equal(c.report("dash").warnings.find((w) => w.kind === "volume")?.times, 1, "the same window: no second sighting");
  });

  it("a worker's steps read back from the files never count toward the version's volume", async () => {
    const root = await fresh();
    const perViewer = (type: string) => type.startsWith("acme/work/");
    const a = setup({ root, perViewer });
    for (let i = 0; i < L.volume.minute - 1; i++) a.call({ type: "acme/work/next", viewer: `w${i}` });
    a.call({ viewer: "v1" });
    await a.monitor.close();
    const b = createAppMonitor({ root, now: a.at, flushEveryMs: 0, perViewer });
    for (let i = 0; i < 10; i++) b.record({ app: "dash", version: "v1", type: "run/get", config: { i }, viewer: "v1", status: "ok", ms: 1, bytes: 10 });
    assert.deepEqual(b.report("dash").warnings, [], "the minute's 600 were mostly a worker's");
    assert.equal(b.report("dash").hour.calls, L.volume.minute + 10);
  });

  it("whose use a day was: a member who opened the page or did something in it, once, never one whose tab only reads; opens and crashes by member and visitor, a visitor's crash by its message alone; across a restart", async () => {
    const root = await fresh();
    const { monitor, call, tick, at } = setup({ root });
    const day = "2026-10-23";
    assert.equal(await monitor.day("dash", day), null, "an app nobody used");
    // A tab left open: its reads, and even its crash, say nobody is there.
    for (let i = 0; i < 20; i++) call({ from: "member", viewer: "eve" });
    call({ from: "member", viewer: "eve", type: "app/report-error", config: { message: "boom", stack: "at eve" } });
    for (let i = 0; i < 2; i++) call({ from: "member", viewer: "bob", type: "run/launch", did: true });
    // Refused, so nothing was reported.
    call({ from: "member", viewer: "bob", type: "app/report-error", status: "refused", bytes: 0 });
    monitor.opened({ app: "dash", from: "member", viewer: "cat" });
    monitor.opened({ app: "dash", from: "member", viewer: "ann" });
    monitor.opened({ app: "dash", from: "visitor" });
    tick(2 * 60_000);
    // Visitors: one signed in, whose key is on the call, and two not.
    call({ from: "visitor", viewer: "p256:visitorkey", log: false });
    for (let i = 0; i < 2; i++) call({ from: "visitor", viewer: "p256:visitorkey", type: "app/report-error", config: { message: "x is undefined", stack: "at https://elsewhere/visit-7", page: "visit-7" } });
    // A host's account and an open strut's page: calls, and nobody.
    call({ viewer: "secp:host", did: true });
    call({ viewer: undefined });
    // Nobody's use.
    call({ from: "member", viewer: "load-1", did: true, use: false });
    call({ from: "member", viewer: "load-1", use: false, type: "app/report-error", config: { message: "load" } });
    await monitor.flush();
    const want = {
      calls: 29, failed: 1, minutes: 2, people: ["ann", "bob", "cat"], opens: 2, visitorOpens: 1,
      crashes: 1, visitorCrashes: 2, visitorErrors: ["x is undefined"],
    };
    assert.deepEqual(await monitor.day("dash", day), want);
    // What the file holds follows the minutes, and names no visitor.
    const file = join(root, "dash", USAGE_DIR, `${day}.jsonl`);
    const text = await readFile(file, "utf8");
    assert.doesNotMatch(text, /visitorkey|visit-7|elsewhere|secp:host|load-1|eve/);
    assert.ok(text.trim().split("\n").length <= 4, text);
    // Written again: nothing more to say.
    await monitor.flush();
    assert.equal(await readFile(file, "utf8"), text);
    // After a restart a member already named that day is not named again.
    const after = restart(root, at);
    after.record({ app: "dash", version: "v1", type: "run/launch", config: {}, viewer: "ann", from: "member", did: true, status: "ok", ms: 1, bytes: 1 });
    after.opened({ app: "dash", from: "visitor" });
    await after.flush();
    assert.deepEqual(await after.day("dash", day), { ...want, calls: 30, visitorOpens: 2 });
    assert.equal((await readFile(file, "utf8")).split('"ann"').length - 1, 1, "ann once in the day's file");
    // The load test's calls are load all the same.
    assert.equal(after.report("dash").day.calls, 32);
    // The next day starts over.
    tick(24 * 60 * 60_000);
    after.opened({ app: "dash", from: "member", viewer: "ann" });
    await after.flush();
    assert.deepEqual((await after.day("dash", "2026-10-24"))?.people, ["ann"]);
    assert.deepEqual((await after.day("dash", day))?.people, ["ann", "bob", "cat"]);
  });

  it("an hour of made-up crashes writes a few short messages, each once, then counts; a restart starts no new allowance", async () => {
    const root = await fresh();
    const { monitor, tick, at } = setup({ root });
    const file = join(root, "dash", USAGE_DIR, "2026-10-23.jsonl");
    // 200 a minute, each message new, long, and all control characters or quotes.
    const report = (m: AppMonitor, i: number) => m.record({ app: "dash", version: "v1", type: "app/report-error", config: { message: `${i}\u0001\n${'\u0002"'.repeat(3000)}` }, from: "visitor", log: false, status: "ok", ms: 1, bytes: 10 });
    let n = 0;
    for (let flush = 0; flush < 240; flush++) {
      for (let i = 0; i < 50; i++) report(monitor, n++);
      await monitor.flush();
      tick(15_000);
    }
    const day = (await monitor.day("dash", "2026-10-23"))!;
    assert.deepEqual([day.visitorCrashes, day.crashes, day.visitorErrors.length], [12_000, 0, VISITOR_CRASH_MESSAGES]);
    for (const m of day.visitorErrors) assert.ok(m.length <= VISITOR_CRASH_CHARS + 1 && !/\p{Cc}/u.test(m), JSON.stringify(m));
    const text = await readFile(file, "utf8");
    assert.equal(text.split('"messages"').length - 1, 1, "written once");
    // A minute's counts and the warning, a flush: none of it theirs to lengthen.
    assert.ok(text.length < 240 * 600, `${text.length} characters`);
    const again = restart(root, at);
    for (let i = 0; i < 50; i++) report(again, n++);
    await again.flush();
    assert.deepEqual(again.visitorErrors("dash"), day.visitorErrors, "the day's first ones, still");
    assert.equal((await again.day("dash", "2026-10-23"))!.visitorCrashes, 12_050);
    // Yesterday's are still said, by a server started today too; the day
    // before's are not. Once an app is in memory, no file is read for them.
    tick(24 * 60 * 60_000);
    report(again, n++);
    const { value, reads } = await countReads(root, async () => again.visitorErrors("dash"));
    assert.deepEqual([value.length, value.slice(0, -1), reads], [VISITOR_CRASH_MESSAGES + 1, day.visitorErrors, []]);
    await again.flush();
    assert.deepEqual(restart(root, at).visitorErrors("dash"), value);
    tick(24 * 60 * 60_000);
    assert.deepEqual(again.visitorErrors("dash"), value.slice(-1));
    tick(24 * 60 * 60_000);
    assert.deepEqual(again.visitorErrors("dash"), []);
  });

  it("a visitor's open reads no file, the first after a restart included, and loses nothing the files hold", async () => {
    const root = await fresh();
    const { monitor, call, tick, at } = setup({ root });
    monitor.opened({ app: "dash", from: "member", viewer: "ann" });
    for (let i = 0; i < 700; i++) call({ from: "member" });
    await monitor.flush();
    const before = monitor.brief("dash");
    const again = restart(root, at);
    const { reads } = await countReads(root, async () => {
      again.opened({ app: "dash", from: "visitor" });
      await again.flush();
    });
    assert.deepEqual(reads, []);
    again.opened({ app: "dash", from: "visitor" });
    // Read back at the first call or report that needs it.
    again.opened({ app: "dash", from: "member", viewer: "ann" });
    assert.deepEqual(again.brief("dash"), before);
    await again.flush();
    const day = (await again.day("dash", "2026-10-23"))!;
    assert.deepEqual([day.visitorOpens, day.opens, day.people, day.calls], [2, 2, ["ann"], 700]);
    const text = await readFile(join(root, "dash", USAGE_DIR, "2026-10-23.jsonl"), "utf8");
    assert.equal(text.split('"ann"').length - 1, 1, "still named once");
    // Opened before midnight, first called after it: each on its own day.
    const late = restart(root, at);
    late.opened({ app: "dash", from: "visitor" });
    tick(24 * 60 * 60_000);
    late.opened({ app: "dash", from: "member", viewer: "bob" });
    await late.flush();
    assert.equal((await late.day("dash", "2026-10-23"))!.visitorOpens, 3);
    assert.deepEqual((await late.day("dash", "2026-10-24"))!.people, ["bob"]);
  });

  it("many visitors each setting a warning off write one line a flush, and no word of theirs", async () => {
    const root = await fresh();
    const { monitor, call } = setup({ root });
    for (let v = 0; v < 20; v++) {
      for (let i = 0; i < 60; i++) call({ from: "visitor", viewer: `visit-${v}`, log: false, type: "app/report-error", config: { message: `row ${i} of pat@example.com`, stack: "at https://shop.example/#order=991" } });
      // A refusal says the name it was asked for.
      for (let i = 0; i < 30; i++) call({ from: "visitor", viewer: `visit-${v}`, log: false, type: "run/launch", config: { workflow: "pat@example.com" }, status: "refused", bytes: 0, error: 'step_run refused: workflow "pat@example.com" is not granted' });
    }
    const { warnings } = monitor.report("dash");
    assert.deepEqual(warnings.map((w) => [w.kind, w.times, w.example, w.error]).filter(([k]) => k !== "volume").sort(), [["failing", 20, undefined, undefined], ["fanout", 20, undefined, undefined]]);
    assert.equal(warnings.find((w) => w.kind === "failing")!.message, "run/launch failed 30 times in a minute");
    await monitor.flush();
    const lines = (await readFile(join(root, "dash", USAGE_DIR, "2026-10-23.jsonl"), "utf8")).split("\n").filter((l) => l.includes('"warning"'));
    assert.ok(lines.length <= 6, `${lines.length} lines`);
    assert.ok(!lines.some((l) => l.includes("pat@") || l.includes("shop.example") || l.includes("visit-")), lines.join("\n"));
  });

  it("a day only the disk refused is not lost: what a write could not take goes out with the next", async () => {
    const root = await fresh();
    const { monitor, call } = setup({ root });
    // A file where the folder belongs: nothing can be written.
    await mkdir(join(root, "dash"));
    await writeFile(join(root, "dash", USAGE_DIR), "");
    const warn = mock.method(console, "warn", () => {});
    monitor.opened({ app: "dash", from: "member", viewer: "ann" });
    call({ from: "member" });
    call({ from: "visitor", viewer: undefined, type: "app/report-error", config: { message: "boom" } });
    await monitor.flush();
    await monitor.flush();
    assert.equal(warn.mock.callCount(), 1, "said once");
    warn.mock.restore();
    assert.equal(await monitor.day("dash", "2026-10-23"), null);
    await unlink(join(root, "dash", USAGE_DIR));
    // Nothing new to say, and still it is written.
    await monitor.flush();
    const day = (await monitor.day("dash", "2026-10-23"))!;
    assert.deepEqual([day.people, day.opens, day.calls, day.visitorErrors], [["ann"], 1, 2, ["boom"]]);
    call({ from: "member" });
    await monitor.flush();
    assert.equal((await monitor.day("dash", "2026-10-23"))!.calls, 3, "once each");
  });

  it("one file per UTC day under the app's .usage, a minute's lines summed on read, 30 days kept, a forgotten app's files gone", async () => {
    const root = await fresh();
    const { monitor, call, tick, at } = setup({ root });
    call({ app: "acme/hvac", type: "run/get", bytes: 7, ms: 3 });
    await monitor.flush();
    call({ app: "acme/hvac", type: "run/get", bytes: 5, ms: 1 });
    await monitor.flush();
    const dir = join(root, "acme", "hvac", USAGE_DIR);
    const lines = (await readFile(join(dir, "2026-10-23.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines, [
      { at: "2026-10-23T12:00:00.000Z", version: "v1", types: { "run/get": [1, 0, 7, 3] } },
      { at: "2026-10-23T12:00:00.000Z", version: "v1", types: { "run/get": [1, 0, 5, 1] } },
    ]);
    assert.deepEqual(restart(root, at).report("acme/hvac").types, [{ type: "run/get", calls: 2, errors: 0, bytes: 12, ms: 4 }]);
    // Thirty days on, the first day's file goes when the app is next counted.
    await writeFile(join(dir, "2026-09-01.jsonl"), "");
    tick(31 * 24 * 60 * 60_000);
    call({ app: "acme/hvac" });
    await monitor.flush();
    assert.deepEqual((await readdir(dir)).sort(), ["2026-11-23.jsonl"]);
    // Read back on first touch, the old ones pruned too.
    await writeFile(join(dir, "2026-09-01.jsonl"), "");
    const reread = restart(root, at);
    assert.equal(reread.report("acme/hvac").day.calls, 1, "the day before is past the report");
    await reread.flush();
    assert.deepEqual((await readdir(dir)).sort(), ["2026-11-23.jsonl"]);
    monitor.forget("acme/hvac");
    await monitor.flush();
    await assert.rejects(readdir(dir), /ENOENT/);
  });
});
