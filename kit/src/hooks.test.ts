import { teardownDom, useActEnvironment } from "./test-dom.js";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient } from "@tanstack/react-query";
import { FILES_META, PUBLIC_RUNNABLE_META, PUBLIC_VIEW_META, SERVER_NAME_META, StrutError, fileLinkUrl, isPublicView, paymentRequiredOf, publicRunnable, serverName, type StrutClient } from "./client.js";
import { BridgeHost, HOST_WALLET_CONTEXT, createStaticHost, type BridgeApp, type StaticHost } from "./host.js";
import { LOCALE_CAPABILITY, LOCALE_SET_METHOD } from "./folds/words.js";
import { StrutProvider } from "./provider.js";
import type { ChannelsClient } from "./channels/client.js";
import { EMPTY_CHANNEL, type ChannelFrame, type ChannelState } from "./channels/protocol.js";
import {
  JOB_STEPS, RUN_EVENTS_MAX, RUN_STEPS, RUN_WAIT_MS, anyInFlight, eventsSettled, fileData, filesData, FILE_PART_BYTES, APP_UPLOAD_STEP, isInFlight,
  useAppLink, useShareLink, useUiBase, useCancel, useHost, useLocale, useSetLocale, useLaunch, useRun, useRunEvents, useRuns, useStep, useToolInput, useTranscript, useTranscripts, useUpload, useWorkflow,
  useNames, PEOPLE_NAMES_STEP,
  useSql, useSqlMutation, SQL_STEPS,
  useAssistant, assistantJobs, useJobUpdates, useGraphChanges, FEED_WAIT_MS,
  useAppState, APP_STATE_STEP, APP_STATE_WRITE_MS,
  useRunFile, useRunFileUrl, runFileBlob, useJobFileUrl, jobFileBlob, type RunFile,
  useTask, useWorker, useWorkerLive, useTaskHistory, useOpenTasks, useKept, useKeptTask, useWithdraw, useTaskFile, useTaskFileUrl, taskErrorCode, TASK_WAIT_S, useWorkerSteps,
} from "./hooks.js";
import { WORKER_META, workerSteps } from "./folds/worker-steps.js";
import { workerPackage } from "./client.js";
import { PAGE_CONTEXT, UI_CONTEXT, appLink, shareLink } from "./links.js";

useActEnvironment();

interface Call { type: string; config?: Record<string, unknown>; input?: unknown }

/** A StrutClient that records every call and answers each step type with a fixture. */
function fakeClient(answers: Record<string, (c: Call) => unknown> = {}) {
  const calls: Call[] = [];
  const client: StrutClient = {
    async run(type, config, input) {
      const call: Call = { type, ...(config !== undefined ? { config } : {}), ...(input !== undefined ? { input } : {}) };
      calls.push(call);
      const answer = answers[type] ?? defaults[type];
      return (answer ? answer(call) : { echo: call }) as never;
    },
  };
  return { client, calls };
}

const defaults: Record<string, (c: Call) => unknown> = {
  [RUN_STEPS.list]: (c) => [{ runId: "1", workflow: c.config?.workflow, status: "success" }],
  [RUN_STEPS.get]: (c) => ({ runId: c.config?.runId, workflow: c.config?.workflow, status: "success", output: { n: 1 } }),
  [RUN_STEPS.events]: () => [{ type: "run.start" }, { type: "run.end" }],
  [RUN_STEPS.transcript]: (c) => ({ path: c.config?.path, messages: [{ role: "user", content: "hi" }] }),
  [RUN_STEPS.launch]: () => ({ runId: "9" }),
  [RUN_STEPS.cancel]: () => ({ cancelled: true }),
  [RUN_STEPS.workflow]: (c) => ({ name: c.config?.workflow, description: "a workflow" }),
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait, inside act, until the predicate holds. */
async function until(pred: () => boolean, what: string, ms = 3000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await act(async () => { await sleep(10); });
  }
}

/** Render a hook under StrutProvider; read its latest value with `result()`. */
async function renderHook<T>(use: () => T, opts: { client: StrutClient; host?: StaticHost; channels?: ChannelsClient }) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  let current: T | undefined;
  let renders = 0;
  function Probe() { current = use(); renders++; return null; }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 }, mutations: { retry: false } } });
  const render = () => root.render(createElement(StrutProvider, { client: opts.client, host: opts.host, channels: opts.channels, queryClient }, createElement(Probe)));
  await act(async () => { render(); });
  return {
    result: () => current as T,
    rerender: () => act(async () => { render(); }),
    renders: () => renders,
    // The cache with it: a hook that keeps what it read would hold the process open.
    unmount: () => act(async () => { root.unmount(); container.remove(); queryClient.clear(); }),
  };
}

describe("the run hooks name their step and pass what they were given", () => {
  it("useRuns → run/list with the filter, live and enabled stripped", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => useRuns("wf", { status: "success", automation: "a1", live: true, limit: 5 }), { client });
    await until(() => h.result().data !== undefined, "run/list data");
    assert.deepEqual(calls, [{ type: "run/list", config: { workflow: "wf", status: "success", automation: "a1", limit: 5 } }]);
    assert.equal(h.result().data![0]!.runId, "1");
    await h.unmount();
  });

  it("useRuns(null, { job }) → a job's runs across its workflows (a job's app); null alone asks for nothing", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => ({ job: useRuns(null, { job: "j1" }), none: useRuns(null) }), { client });
    await until(() => h.result().job.data !== undefined, "run/list data");
    assert.deepEqual(calls, [{ type: "run/list", config: { job: "j1" } }]);
    assert.equal(h.result().none.fetchStatus, "idle");
    await h.unmount();
  });

  it("useRun → run/get; live adds `wait` once the run it holds is in flight", async () => {
    let status = "running";
    const { client, calls } = fakeClient({ [RUN_STEPS.get]: (c) => ({ runId: c.config?.runId, workflow: "wf", status }) });
    const h = await renderHook(() => useRun("wf", "r1", { live: true }), { client });
    await until(() => h.result().data !== undefined, "run/get data");
    assert.deepEqual(calls, [{ type: "run/get", config: { workflow: "wf", runId: "r1" } }], "the first read never waits");
    status = "success";
    await act(async () => { await h.result().refetch(); });
    assert.deepEqual(calls[1], { type: "run/get", config: { workflow: "wf", runId: "r1", wait: RUN_WAIT_MS } });
    await act(async () => { await h.result().refetch(); });
    assert.deepEqual(calls[2], { type: "run/get", config: { workflow: "wf", runId: "r1" } }, "a settled run is read without waiting");
    await h.unmount();
  });

  it("useRun without a runId calls nothing", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => useRun("wf", undefined), { client });
    await act(async () => { await sleep(30); });
    assert.deepEqual(calls, []);
    await h.unmount();
  });

  it("useRunEvents → run/events", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => useRunEvents("wf", "r1"), { client });
    await until(() => h.result().data !== undefined, "events");
    assert.deepEqual(calls, [{ type: "run/events", config: { workflow: "wf", runId: "r1" } }]);
    assert.equal(h.result().data!.length, 2);
    await h.unmount();
  });

  it("useRunEvents live reads only what was appended (`skip`), and stops once the run settles", async () => {
    const log: Array<{ type: string; n?: number }> = [{ type: "run.start" }, { type: "step.start", n: 1 }];
    const { client, calls } = fakeClient({ [RUN_STEPS.events]: (c) => log.slice(Number(c.config?.skip ?? 0)) });
    const h = await renderHook(() => useRunEvents("wf", "r1", { live: true, intervalMs: 20 }), { client });
    await until(() => h.result().data?.length === 2, "the first read");
    const first = h.result().data;
    await until(() => calls.length >= 3, "two more polls");
    assert.equal(h.result().data, first, "nothing new: the same array");
    log.push({ type: "step.end", n: 1 }, { type: "run.cancelled" });
    await until(() => h.result().data?.length === 4, "the appended events");
    assert.deepEqual(h.result().data!.slice(0, 2), first);
    const skips = calls.map((c) => c.config?.skip);
    assert.equal(skips[0], undefined);
    // Every poll asked from what it had; the one that brought the terminal event was the last.
    assert.ok(skips.slice(1).every((s) => s === 2), String(skips));
    const settled = calls.length;
    await act(async () => { await sleep(80); });
    assert.equal(calls.length, settled, "a cancelled run's log is settled: no more polls");
    await h.unmount();
  });

  it("useRunEvents pages past run/events' cap, starting each page before a cut answer's terminal event", async () => {
    const log = [...Array.from({ length: RUN_EVENTS_MAX + 10 }, (_, n) => ({ type: "step.start", n })), { type: "run.end" }];
    // The server's cut: the head, and the last event.
    const cut = (from: number) => {
      const rest = log.slice(from);
      return rest.length <= RUN_EVENTS_MAX ? rest : [...rest.slice(0, RUN_EVENTS_MAX - 1), rest.at(-1)!];
    };
    const { client, calls } = fakeClient({ [RUN_STEPS.events]: (c) => cut(Number(c.config?.skip ?? 0)) });
    const h = await renderHook(() => useRunEvents("wf", "r1"), { client });
    await until(() => h.result().data !== undefined, "the paged log");
    assert.deepEqual(calls.map((c) => c.config?.skip), [undefined, RUN_EVENTS_MAX - 1]);
    assert.deepEqual(h.result().data, log);
    await h.unmount();
  });

  it("useTranscripts reads each path once, one call at a time, and skips one it cannot read", async () => {
    let inFlight = 0;
    let most = 0;
    const { client, calls } = fakeClient({
      [RUN_STEPS.transcript]: async (c) => {
        most = Math.max(most, ++inFlight);
        await sleep(10);
        inFlight--;
        if (c.config?.path === "wf/gone") throw new Error("No transcript");
        return { path: c.config?.path, messages: [] };
      },
    });
    let paths = ["wf/a", "wf/gone", "wf/b"];
    const h = await renderHook(() => useTranscripts("wf", "r1", paths), { client });
    await until(() => h.result().size === 2, "two transcripts");
    assert.deepEqual([...h.result().keys()], ["wf/a", "wf/b"]);
    assert.equal(most, 1);
    paths = [...paths, "wf/c"];
    await h.rerender();
    await until(() => h.result().size === 3, "the new path");
    assert.deepEqual(calls.map((c) => c.config?.path), ["wf/a", "wf/gone", "wf/b", "wf/gone", "wf/c"]);
    await h.unmount();
  });

  it("useTranscript → run/transcript, `full` only when asked; nothing without a path", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => useTranscript("wf", "r1", "wf/agent"), { client });
    await until(() => h.result().data !== undefined, "transcript");
    assert.deepEqual(calls, [{ type: "run/transcript", config: { workflow: "wf", runId: "r1", path: "wf/agent" } }]);
    assert.deepEqual(h.result().data, { path: "wf/agent", messages: [{ role: "user", content: "hi" }] });
    await h.unmount();
    const thread = fakeClient();
    const t = await renderHook(() => useTranscript("wf", "r1", "wf/agent", { full: true }), { client: thread.client });
    await until(() => t.result().data !== undefined, "the thread");
    assert.deepEqual(thread.calls, [{ type: "run/transcript", config: { workflow: "wf", runId: "r1", path: "wf/agent", full: true } }]);
    await t.unmount();
    const none = fakeClient();
    const n = await renderHook(() => useTranscript("wf", "r1", undefined), { client: none.client });
    await act(async () => { await sleep(30); });
    assert.deepEqual(none.calls, []);
    await n.unmount();
  });

  it("useNames → people/names once for the list, 200 actors a call, keeping only those with a name; nothing for none", async () => {
    const { client, calls } = fakeClient({
      [PEOPLE_NAMES_STEP]: (c) => ({ people: Object.fromEntries((c.config!.actors as string[]).map((a) => [a, a === "a-1" ? { name: "Ada" } : a === "x-249" ? { name: "X" } : {}])) }),
    });
    const actors = ["b-2", "a-1", "a-1", ...Array.from({ length: 250 }, (_, i) => `x-${i}`)];
    const h = await renderHook(() => useNames(actors), { client });
    await until(() => h.result().data !== undefined, "names");
    assert.deepEqual(h.result().data, { "a-1": "Ada", "x-249": "X" });
    assert.deepEqual(calls.map((c) => (c.config!.actors as string[]).length), [200, 52], "252 distinct actors, two calls");
    await h.unmount();
    const none = fakeClient();
    const h2 = await renderHook(() => useNames([]), { client: none.client });
    await sleep(20);
    assert.equal(none.calls.length, 0);
    await h2.unmount();
  });

  it("useNames: a newer answer for a person reaches every list holding them, so two lists never disagree", async () => {
    let wendy = "Wendy Worker";
    const { client } = fakeClient({
      [PEOPLE_NAMES_STEP]: (c) => ({ people: Object.fromEntries((c.config!.actors as string[]).map((a) => [a, a === "w-1" ? { name: wendy } : a === "a-1" ? { name: "Ada" } : {}])) }),
    });
    let second = false;
    const h = await renderHook(() => ({ workers: useNames(["w-1", "a-1"]), support: useNames(["w-1", "b-2"], { enabled: second }) }), { client });
    await until(() => h.result().workers.data !== undefined, "the first list");
    assert.deepEqual(h.result().workers.data, { "w-1": "Wendy Worker", "a-1": "Ada" });
    wendy = "Wendy W";
    second = true;
    await h.rerender();
    await until(() => h.result().support.data !== undefined, "the second list");
    assert.deepEqual(h.result().support.data, { "w-1": "Wendy W" });
    await until(() => h.result().workers.data?.["w-1"] === "Wendy W", "the first list to take the newer name");
    assert.equal(h.result().workers.data?.["a-1"], "Ada", "a person only the first list holds keeps their name");
    await h.unmount();
  });

  it("useSql → sqlite/query as a query; useSqlMutation's exec and batch write, then every useSql read refetches", async () => {
    let n = 0;
    const { client, calls } = fakeClient({
      [SQL_STEPS.query]: () => ({ columns: ["n"], rows: [{ n }], truncated: false }),
      [SQL_STEPS.exec]: () => ({ changes: 1, lastInsertRowid: ++n }),
      [SQL_STEPS.batch]: (c) => ({ results: (c.config!.statements as unknown[]).map(() => ({ changes: 1, lastInsertRowid: ++n })) }),
    });
    const h = await renderHook(() => ({ read: useSql<{ n: number }>("SELECT count(*) AS n FROM t WHERE k = ?", ["a"], { maxRows: 5 }), write: useSqlMutation() }), { client });
    await until(() => h.result().read.data !== undefined, "rows");
    assert.deepEqual(calls[0], { type: "sqlite/query", config: { sql: "SELECT count(*) AS n FROM t WHERE k = ?", params: ["a"], maxRows: 5 } });
    assert.equal(h.result().read.data!.rows[0]!.n, 0);
    await act(async () => { await h.result().write.exec("INSERT INTO t (k) VALUES (?)", ["a"]); });
    await until(() => h.result().read.data!.rows[0]!.n === 1, "refetched after the exec");
    await act(async () => { await h.result().write.batch(["DELETE FROM t", { sql: "INSERT INTO t (k) VALUES (?)", params: ["b"] }]); });
    await until(() => h.result().read.data!.rows[0]!.n === 3, "refetched after the batch");
    assert.deepEqual(calls.filter((c) => c.type !== "sqlite/query").map((c) => c.type), ["sqlite/exec", "sqlite/batch"]);
    assert.deepEqual(calls.find((c) => c.type === "sqlite/batch")!.config, { statements: ["DELETE FROM t", { sql: "INSERT INTO t (k) VALUES (?)", params: ["b"] }] });
    await h.unmount();
    // No SQL: nothing asked.
    const none = fakeClient();
    const h2 = await renderHook(() => useSql(undefined), { client: none.client });
    await sleep(20);
    assert.equal(none.calls.length, 0);
    await h2.unmount();
  });

  it("useWorkflow → run/workflow", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => useWorkflow("wf"), { client });
    await until(() => h.result().data !== undefined, "workflow");
    assert.deepEqual(calls, [{ type: "run/workflow", config: { workflow: "wf" } }]);
    assert.equal(h.result().data!.description, "a workflow");
    await h.unmount();
  });
});

describe("a job's file of any size, read in parts", () => {
  const PART = 1000;
  const film = Buffer.from(Array.from({ length: PART * 2 + 7 }, (_, i) => i % 251));
  /** `job/file` over `film`, a part at a time. */
  const answer = (c: Call, over: Record<string, unknown> = {}) => {
    const at = c.config?.at as number;
    return { path: c.config?.path, mediaType: "video/quicktime", size: film.length, version: "v1", at, data: film.subarray(at, at + PART).toString("base64"), ...over };
  };

  it("jobFileBlob: every part in turn, joined, of the file's type; progress after each", async () => {
    const { client, calls } = fakeClient({ "job/file": answer });
    const seen: number[] = [];
    const blob = await jobFileBlob(client, "library", "uploads/take.mov", { onProgress: (n) => seen.push(n) });
    assert.equal(blob.type, "video/quicktime");
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), film);
    assert.deepEqual(calls.map((c) => c.config), [0, 1000, 2000].map((at) => ({ job: "library", path: "uploads/take.mov", at })));
    assert.deepEqual(seen, [1000 / 2007, 2000 / 2007, 1]);

    const empty = fakeClient({ "job/file": () => ({ mediaType: "text/plain", size: 0, version: "v1", data: "" }) });
    assert.equal((await jobFileBlob(empty.client, "library", "uploads/empty.txt")).size, 0);
    assert.equal(empty.calls.length, 1);
  });

  it("a part the network lost is asked for again, not the file; a refusal, a file written meanwhile and one cut short are errors", async () => {
    let lost = 0;
    const flaky = fakeClient({ "job/file": (c) => { if (c.config?.at === 1000 && !lost++) throw new Error("Failed to fetch"); return answer(c); } });
    assert.deepEqual(Buffer.from(await (await jobFileBlob(flaky.client, "library", "uploads/take.mov")).arrayBuffer()), film);
    assert.deepEqual(flaky.calls.map((c) => c.config?.at), [0, 1000, 1000, 2000]);

    const none = fakeClient({ "job/file": () => { throw new Error('No file "uploads/x.mov" in job "library"'); } });
    await assert.rejects(jobFileBlob(none.client, "library", "uploads/x.mov"), /No file/);
    assert.equal(none.calls.length, 1, "an answer is not asked for again");
    const written = fakeClient({ "job/file": (c) => answer(c, c.config?.at ? { version: "v2" } : {}) });
    await assert.rejects(jobFileBlob(written.client, "library", "uploads/take.mov"), /changed while it was read/);
    const cut = fakeClient({ "job/file": (c) => answer(c, c.config?.at ? { data: "" } : {}) });
    await assert.rejects(jobFileBlob(cut.client, "library", "uploads/take.mov"), /ended at 1000 of 2007 bytes/);
  });

  it("useJobFileUrl: how far it is, then a blob: URL, read once however many show it and let go of on unmount; nothing without a path", async () => {
    const revoked: string[] = [];
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (u: string) => { revoked.push(u); revoke(u); };
    try {
      let go: () => void = () => {};
      const held = new Promise<void>((r) => { go = r; });
      const { client, calls } = fakeClient({ "job/file": async (c) => { if (c.config?.at) await held; return answer(c); } });
      const h = await renderHook(() => ({ a: useJobFileUrl("library", "uploads/take.mov"), b: useJobFileUrl("library", "uploads/take.mov"), none: useJobFileUrl("library", undefined) }), { client });
      await until(() => h.result().a.progress > 0, "the first part");
      assert.deepEqual([h.result().a.url, h.result().a.pending, h.result().a.progress, h.result().b.progress], [null, true, 1000 / 2007, 1000 / 2007]);
      go();
      await until(() => h.result().a.url !== null && h.result().b.url !== null, "the URL");
      const { a, b, none } = h.result();
      assert.match(a.url!, /^blob:/);
      assert.deepEqual([a.pending, a.error, a.progress, a.file!.size, none.url, none.pending, none.progress], [false, null, 1, film.length, null, false, 0]);
      assert.equal(calls.length, 3, "one read for both");
      await h.unmount();
      assert.deepEqual(revoked.sort(), [a.url!, b.url!].sort());

      const bad = fakeClient({ "job/file": () => { throw new Error("No file"); } });
      const e = await renderHook(() => useJobFileUrl("library", "uploads/x.mov"), { client: bad.client });
      await until(() => e.result().error !== null, "the error");
      assert.deepEqual([e.result().url, e.result().pending], [null, false]);
      await e.unmount();
    } finally {
      URL.revokeObjectURL = revoke;
    }
  });

  it("useJobFileUrl stops reading once nothing shows the file", async () => {
    let go: () => void = () => {};
    const held = new Promise<void>((r) => { go = r; });
    const { client, calls } = fakeClient({ "job/file": async (c) => { if (c.config?.at === 1000) await held; return answer(c); } });
    const h = await renderHook(() => useJobFileUrl("library", "uploads/take.mov"), { client });
    await until(() => calls.length === 2, "the second part");
    await h.unmount();
    go();
    await sleep(30);
    assert.equal(calls.length, 2);
  });
});

describe("a run's file as a URL the page can load", () => {
  const glb = Buffer.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 0xff]);
  const model: RunFile = { path: "out/ship.glb", mediaType: "model/gltf-binary", bytes: glb.length, base64: glb.toString("base64") };

  it("runFileBlob: the bytes from base64 or the text, of the file's type; a file cut short throws", async () => {
    const b = runFileBlob(model);
    assert.equal(b.type, "model/gltf-binary");
    assert.deepEqual(Buffer.from(await b.arrayBuffer()), glb);
    const t = runFileBlob({ path: "a.csv", mediaType: "text/csv", bytes: 4, text: "a,b\n" });
    assert.equal(await t.text(), "a,b\n");
    assert.throws(() => runFileBlob({ ...model, bytes: 12e6, truncated: true }), /out\/ship\.glb is 11\.4 MB, too big to read through one call/);
  });

  it("useRunFile → run/files once, kept; an initial file is shown without a call; nothing without a path", async () => {
    const { client, calls } = fakeClient({ [RUN_STEPS.files]: () => model });
    const h = await renderHook(() => useRunFile("wf", "r1", "out/ship.glb"), { client });
    await until(() => h.result().data !== undefined, "the file");
    assert.deepEqual(calls, [{ type: "run/files", config: { workflow: "wf", runId: "r1", path: "out/ship.glb" } }]);
    await h.rerender();
    assert.equal(calls.length, 1, "read once");
    await h.unmount();
    const given = fakeClient();
    const g = await renderHook(() => useRunFile("wf", "r1", "out/ship.glb", { initial: model }), { client: given.client });
    assert.equal(g.result().data, model);
    const n = await renderHook(() => useRunFile("wf", "r1", undefined), { client: given.client });
    await act(async () => { await sleep(30); });
    assert.deepEqual(given.calls, []);
    await g.unmount();
    await n.unmount();
  });

  it("useRunFileUrl: a blob: URL of the file's bytes, let go of on unmount; a missing file is null, a cut one an error", async () => {
    const revoked: string[] = [];
    const revoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (u: string) => { revoked.push(u); revoke(u); };
    try {
      const { client } = fakeClient({ [RUN_STEPS.files]: () => model });
      const h = await renderHook(() => useRunFileUrl("wf", "r1", "out/ship.glb"), { client });
      await until(() => h.result().url !== null, "the URL");
      const url = h.result().url!;
      assert.match(url, /^blob:/);
      assert.equal(h.result().pending, false);
      assert.equal(h.result().error, null);
      assert.equal(h.result().file, model);
      await h.unmount();
      assert.deepEqual(revoked, [url], "let go of once the component goes");

      const none = fakeClient({ [RUN_STEPS.files]: () => null });
      const m = await renderHook(() => useRunFileUrl("wf", "r1", "nope.glb"), { client: none.client });
      await until(() => !m.result().pending, "the answer");
      assert.deepEqual([m.result().url, m.result().error, m.result().file], [null, null, null]);
      await m.unmount();

      const cut = fakeClient({ [RUN_STEPS.files]: () => ({ ...model, bytes: 12e6, truncated: true }) });
      const c = await renderHook(() => useRunFileUrl("wf", "r1", "out/ship.glb"), { client: cut.client });
      await until(() => c.result().error !== null, "the error");
      assert.equal(c.result().url, null);
      assert.match(c.result().error!.message, /too big to read through one call/);
      await c.unmount();
    } finally {
      URL.revokeObjectURL = revoke;
    }
  });
});

describe("the mutations", () => {
  it("useLaunch fires nothing until launch() is called, then run/launch with input, params and key", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => ({ launch: useLaunch("wf"), runs: useRuns("wf") }), { client });
    await until(() => h.result().runs.data !== undefined, "run/list");
    await act(async () => { await sleep(30); });
    assert.deepEqual(calls.map((c) => c.type), ["run/list"], "mounting a launcher launches nothing");
    assert.equal(h.result().launch.pending, false);
    let result: unknown;
    await act(async () => { result = await h.result().launch.launch({ q: 1 }, { temperature: 0 }, "key-1"); });
    assert.deepEqual(result, { runId: "9" });
    assert.deepEqual(calls[1], { type: "run/launch", config: { workflow: "wf", input: { q: 1 }, params: { temperature: 0 }, key: "key-1" } });
    await until(() => calls.filter((c) => c.type === "run/list").length === 2, "the run list invalidated by the launch");
    await until(() => h.result().launch.data !== undefined, "the launch's data");
    assert.deepEqual(h.result().launch.data, { runId: "9" });
    await h.unmount();
  });

  it("useLaunch: a payment_required its host did not pay is an error the page can show, never a launch", async () => {
    const p = { macaroon: "m", invoice: "lnbc1", usd: 0.5, sats: 500 };
    assert.deepEqual(paymentRequiredOf({ payment_required: p }), p);
    assert.equal(paymentRequiredOf({ runId: "1" }), undefined);
    const { client } = fakeClient({ [RUN_STEPS.launch]: () => ({ payment_required: p }) });
    const h = await renderHook(() => useLaunch("priced"), { client });
    let caught: unknown;
    await act(async () => {
      await h.result().launch({}).catch((e: unknown) => {
        caught = e;
      });
    });
    assert.ok(caught instanceof StrutError);
    assert.match((caught as Error).message, /^payment_required: a run of priced costs \$0\.5, and this page's host does not pay for runs$/);
    await h.unmount();
  });

  it("useLaunch passes only what was given", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => useLaunch("wf"), { client });
    await act(async () => { await h.result().launch(); });
    assert.deepEqual(calls, [{ type: "run/launch", config: { workflow: "wf" } }]);
    await h.unmount();
  });

  it("useLaunch(workflow, { job }) launches under the job; files go as the run's attachments, base64", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => useLaunch("ask", { job: "library", title: "Library" }), { client });
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    await act(async () => { await h.result().launch({ question: "what?" }, undefined, undefined, [file]); });
    assert.deepEqual(calls, [{
      type: "run/launch",
      config: {
        workflow: "ask", input: { question: "what?" }, job: "library", title: "Library",
        attachments: [{ name: "notes.txt", mediaType: "text/plain", data: Buffer.from("hello").toString("base64") }],
      },
    }]);
    await h.unmount();
  });

  it("fileData reads a file to base64 in slices, a file past one slice whole", async () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 251);
    const out = await fileData(new File([bytes], "blob.bin"));
    assert.deepEqual([out.name, out.mediaType], ["blob.bin", undefined]);
    assert.deepEqual(new Uint8Array(Buffer.from((out as { data: string }).data, "base64")), bytes);
  });

  it("fileData sends a file over FILE_PART_BYTES in parts (app/upload) and names it by its upload; filesData carries one call's first files inline", async () => {
    const sent: Buffer[] = [];
    const { client, calls } = fakeClient({
      [APP_UPLOAD_STEP]: (c) => {
        assert.equal(c.config?.at, sent.reduce((n, b) => n + b.length, 0), "each part at the size sent so far");
        assert.equal(c.config?.upload, sent.length ? "u1" : undefined);
        sent.push(Buffer.from(String(c.config?.data), "base64"));
        return { upload: "u1", size: (c.config?.at as number) + sent.at(-1)!.length };
      },
    });
    const big = new Uint8Array(FILE_PART_BYTES * 2 + 5).map((_, i) => i % 253);
    const out = await fileData(new File([big], "thesis.pdf", { type: "application/pdf" }), client);
    assert.deepEqual(out, { name: "thesis.pdf", mediaType: "application/pdf", upload: "u1" });
    assert.deepEqual(calls.map((c) => c.type), [APP_UPLOAD_STEP, APP_UPLOAD_STEP, APP_UPLOAD_STEP]);
    assert.deepEqual(new Uint8Array(Buffer.concat(sent)), big, "the parts are the file");
    assert.ok("data" in (await fileData(new File([big], "thesis.pdf"))), "with no client, inline as before");

    sent.length = 0;
    calls.length = 0;
    const six = new File([new Uint8Array(6 * 1024 * 1024)], "a.png", { type: "image/png" });
    const list = await filesData([six, six, new File(["hi"], "n.txt")], client);
    assert.deepEqual(list.map((f) => ("data" in f ? "inline" : "parts")), ["inline", "parts", "inline"], "inline while the call's files stay within FILE_PART_BYTES");
    assert.equal(calls.length, 1);
  });

  it("useUpload(job) sends nothing until upload(); then job/upload with the file, job/delete-upload by path", async () => {
    const { client, calls } = fakeClient({
      [JOB_STEPS.upload]: (c) => ({ job: `app/x/${c.config?.job}`, path: `uploads/${c.config?.name}`, name: c.config?.name, mediaType: "image/png", size: 3 }),
      [JOB_STEPS.deleteUpload]: (c) => ({ job: `app/x/${c.config?.job}`, path: c.config?.path, removed: true }),
    });
    const h = await renderHook(() => useUpload("library"), { client });
    await act(async () => { await sleep(20); });
    assert.deepEqual(calls, [], "mounting uploads nothing");
    let saved: unknown;
    await act(async () => { saved = await h.result().upload(new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" })); });
    assert.deepEqual(calls[0], { type: "job/upload", config: { job: "library", name: "shot.png", mediaType: "image/png", data: "AQID" } });
    assert.deepEqual(saved, { job: "app/x/library", path: "uploads/shot.png", name: "shot.png", mediaType: "image/png", size: 3 });
    await until(() => h.result().data !== undefined, "the upload's data");
    await act(async () => { await h.result().remove("uploads/shot.png"); });
    assert.deepEqual(calls[1], { type: "job/delete-upload", config: { job: "library", path: "uploads/shot.png" } });
    await h.unmount();
  });

  it("useCancel → run/cancel", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => useCancel(), { client });
    await act(async () => { await h.result().cancel("wf", "r1"); });
    assert.deepEqual(calls, [{ type: "run/cancel", config: { workflow: "wf", runId: "r1" } }]);
    await h.unmount();
  });

  it("useStep(type) → that step, with config and input, only when run() is called", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => useStep<{ echo: Call }>("graph/graph-search"), { client });
    await act(async () => { await sleep(20); });
    assert.deepEqual(calls, []);
    let out: { echo: Call } | undefined;
    await act(async () => { out = await h.result().run({ query: "invoices" }, { limit: 3 }); });
    assert.deepEqual(calls, [{ type: "graph/graph-search", config: { query: "invoices" }, input: { limit: 3 } }]);
    assert.deepEqual(out, { echo: calls[0] });
    await until(() => h.result().data !== undefined, "the mutation's data");
    assert.deepEqual(h.result().data, out);
    await h.unmount();
  });

  it("a refused step surfaces as the mutation's error", async () => {
    const client: StrutClient = { run: async () => { throw new Error("not granted: exec"); } };
    const h = await renderHook(() => useStep("exec"), { client });
    await act(async () => { await h.result().run({ cmd: "ls" }).catch(() => undefined); });
    await until(() => h.result().error !== null, "the mutation's error");
    assert.equal(h.result().error?.message, "not granted: exec");
    await h.unmount();
  });
});

describe("the host hooks", () => {
  it("useToolInput follows the host's tool-input; useHost reads theme and display mode and sends through the host", async () => {
    const sent: string[] = [];
    const opened: string[] = [];
    const host = createStaticHost(
      { theme: "dark", displayMode: "fullscreen", locale: "fr-FR", timeZone: "Europe/Paris" },
      { sendMessage: async (t) => { sent.push(t); }, openLink: async (u) => { opened.push(u); } },
    );
    const { client } = fakeClient();
    const h = await renderHook(() => ({ input: useToolInput<{ view?: string }>(), host: useHost() }), { client, host });
    assert.equal(h.result().input, undefined);
    assert.equal(h.result().host.theme, "dark");
    assert.equal(h.result().host.displayMode, "fullscreen");
    assert.equal(h.result().host.locale, "fr-FR");
    assert.equal(h.result().host.timeZone, "Europe/Paris");
    await act(async () => { host.setToolInput({ view: "runs", runId: "r1" }); });
    assert.deepEqual(h.result().input, { view: "runs", runId: "r1" });
    await act(async () => { host.update({ context: { theme: "light" } }); });
    assert.equal(h.result().host.theme, "light");
    await h.result().host.sendMessage("change the chart to a bar chart");
    await h.result().host.openLink("https://example.com/run/1");
    assert.deepEqual(sent, ["change the chart to a bar chart"]);
    assert.deepEqual(opened, ["https://example.com/run/1"]);
    await h.unmount();
  });

  it("useHost().public: the page is a visitor's when its document carries the public view's mark", async () => {
    const { client } = fakeClient();
    const host = createStaticHost({});
    const h = await renderHook(() => useHost(), { client, host });
    assert.equal(h.result().public, false);
    await h.unmount();
    const meta = document.createElement("meta");
    meta.setAttribute("name", PUBLIC_VIEW_META);
    meta.setAttribute("content", "1");
    document.head.appendChild(meta);
    try {
      assert.equal(isPublicView(), true);
      const v = await renderHook(() => useHost(), { client, host });
      assert.equal(v.result().public, true);
      assert.deepEqual(v.result().runnable, [], "nothing to start unless the document says so");
      assert.deepEqual(v.result().results, {});
      await v.unmount();
    } finally {
      meta.remove();
    }
  });

  it("useHost().runnable: the granted workflows a visitor may start, off the document's meta", async () => {
    const { client } = fakeClient();
    const host = createStaticHost({});
    const meta = document.createElement("meta");
    meta.setAttribute("name", PUBLIC_RUNNABLE_META);
    meta.setAttribute("content", JSON.stringify([{ name: "free-out", results: "output" }, { name: "priced", results: "run" }, 3, "older"]));
    document.head.appendChild(meta);
    try {
      assert.deepEqual(publicRunnable(), ["free-out", "priced", "older"]);
      const h = await renderHook(() => useHost(), { client, host });
      assert.deepEqual(h.result().runnable, ["free-out", "priced", "older"]);
      assert.deepEqual(h.result().results, { "free-out": "output", priced: "run", older: "output" }, "what a visitor reads of its own runs");
      await h.unmount();
      meta.setAttribute("content", "not json");
      assert.deepEqual(publicRunnable(), []);
    } finally {
      meta.remove();
    }
  });

  it("useHost().name: the server's name, off the document's meta; none without one", async () => {
    const { client } = fakeClient();
    const host = createStaticHost({});
    const none = await renderHook(() => useHost(), { client, host });
    assert.equal(none.result().name, undefined);
    await none.unmount();
    const meta = document.createElement("meta");
    meta.setAttribute("name", SERVER_NAME_META);
    meta.setAttribute("content", " Acme Labels ");
    document.head.appendChild(meta);
    try {
      assert.equal(serverName(), "Acme Labels");
      const h = await renderHook(() => useHost(), { client, host });
      assert.equal(h.result().name, "Acme Labels");
      await h.unmount();
      meta.setAttribute("content", "  ");
      assert.equal(serverName(), undefined, "blank is none");
    } finally {
      meta.remove();
    }
  });

  it("appLink names the app and carries its input as one param; useAppLink is this app's", async () => {
    assert.equal(appLink("bench"), "?app=bench");
    assert.equal(appLink("bench", {}), "?app=bench", "no input, a plain open");
    const link = appLink("acme/bench", { view: "/runs", run: 12, live: true, gone: undefined, none: null });
    const q = new URLSearchParams(link.slice(1));
    assert.equal(q.get("app"), "acme/bench");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(q.get("input")!)), { view: "/runs", run: "12", live: "true" });
    assert.deepEqual([...q.keys()], ["app", "input"], "the input stays inside its one param");
    assert.equal(appLink("strut/jamie", { session: "ann/abc" }, { open: "page" }), "?app=strut%2Fjamie&input=session%3Dann%252Fabc&open=page", "as the page, not beside it");
    assert.equal(appLink("strut/jamie", undefined, { open: "page" }), "?app=strut%2Fjamie&open=page");
    assert.equal(appLink("strut/knowledge", { node: "c1" }, { open: "tab" }), "?app=strut%2Fknowledge&input=node%3Dc1&open=tab", "in a new tab");
    assert.equal(appLink("strut/jamie", { session: "x" }, {}), appLink("strut/jamie", { session: "x" }), "no option: as before");

    const { client } = fakeClient();
    const h = await renderHook(() => useAppLink(), { client: { ...client, app: { name: "bench", version: "v3" } } });
    assert.equal(h.result()({ view: "/settings" }), appLink("bench", { view: "/settings" }), "the live app, never its version");
    await h.unmount();
    const bare = await renderHook(() => useAppLink(), { client });
    assert.throws(() => bare.result()(), /no app identity/);
    await bare.unmount();
  });

  it("shareLink puts the input on the host's page; useShareLink reads the page off the host context, none without one", async () => {
    assert.equal(shareLink("https://box.example/", { session: "ann/abc123" }), "https://box.example/?input=session%3Dann%252Fabc123");
    assert.equal(
      shareLink("https://strut.example/?app=strut%2Fjamie&input=session%3Dold", { session: "new" }),
      "https://strut.example/?app=strut%2Fjamie&input=session%3Dnew",
      "the page's own input is replaced",
    );
    assert.equal(shareLink("https://box.example/?input=x"), "https://box.example/", "no input: the page itself");

    const { client } = fakeClient();
    const host = createStaticHost({});
    const h = await renderHook(() => useShareLink(), { client, host });
    assert.equal(h.result(), undefined, "a host with no page address: no link to paste");
    await act(async () => { host.update({ context: { [PAGE_CONTEXT]: "https://box.example/" } }); });
    assert.equal(h.result()?.({ session: "s1" }), "https://box.example/?input=session%3Ds1");
    await act(async () => { host.update({ context: { [PAGE_CONTEXT]: "javascript:alert(1)" } }); });
    assert.equal(h.result(), undefined, "only an http(s) page");
    await h.unmount();
  });

  it("useUiBase reads strut's UI base address from UI_CONTEXT, ignoring non-http(s) values", async () => {
    const { client } = fakeClient();
    const host = createStaticHost({});
    const h = await renderHook(() => useUiBase(), { client, host });
    assert.equal(h.result(), undefined);
    await act(async () => { host.update({ context: { [UI_CONTEXT]: "https://strut.example/lab/" } }); });
    assert.equal(h.result(), "https://strut.example/lab/");
    await act(async () => { host.update({ context: { [UI_CONTEXT]: "javascript:alert(1)" } }); });
    assert.equal(h.result(), undefined);
    await h.unmount();
  });

  it("useHost().walletName: reads the host wallet name from HOST_WALLET_CONTEXT, ignoring blank or non-string values", async () => {
    const { client } = fakeClient();
    const host = createStaticHost({});
    const h = await renderHook(() => useHost(), { client, host });
    assert.equal(h.result().walletName, undefined);
    await act(async () => { host.update({ context: { [HOST_WALLET_CONTEXT]: "Peel" } }); });
    assert.equal(h.result().walletName, "Peel");
    await act(async () => { host.update({ context: { [HOST_WALLET_CONTEXT]: "  Sphinx  " } }); });
    assert.equal(h.result().walletName, "Sphinx");
    await act(async () => { host.update({ context: { [HOST_WALLET_CONTEXT]: "   " } }); });
    assert.equal(h.result().walletName, undefined, "blank is none");
    await act(async () => { host.update({ context: { [HOST_WALLET_CONTEXT]: 42 } }); });
    assert.equal(h.result().walletName, undefined, "non-string is none");
    await h.unmount();
  });
});

describe("useAssistant: a chat with the person's assistant", () => {
  const RUNS: Record<string, { status: string; input: unknown; output?: unknown; error?: { message: string } }> = {
    "3": { status: "success", input: { prompt: "draw a plan", session: "assistant" }, output: { text: "Started it.", artifacts: [] } },
    "2": { status: "success", input: { prompt: "elsewhere", session: "side" }, output: { text: "other thread" } },
    "1": { status: "error", input: { prompt: "hi", session: "assistant" }, error: { message: "boom" } },
  };
  const answers = {
    // Newest first, as run/list answers.
    [RUN_STEPS.list]: () => ["3", "2", "1"].map((runId) => ({ runId, workflow: "orchestrator", status: RUNS[runId]!.status })),
    [RUN_STEPS.get]: (c: Call) => ({ runId: c.config?.runId, workflow: "orchestrator", ...RUNS[c.config?.runId as string]! }),
    [RUN_STEPS.events]: () => [
      { type: "run.start" },
      // As the run log keeps an agent's tool call: the tool is `job_start`,
      // its output the JSON text the model was handed.
      { type: "step.start", path: "orchestrator/turn/001-job_start", stepType: "tool:job_start", input: { prompt: "p", title: "Plan", workflow: "builder" } },
      { type: "step.end", path: "orchestrator/turn/001-job_start", stepType: "tool:job_start", output: JSON.stringify({ job: "app/canvas/j1", runId: "77", callback: false }) },
      { type: "step.end", path: "orchestrator/turn/002-job_list", stepType: "tool:job_list", output: JSON.stringify({ jobs: [] }) },
      { type: "run.end" },
    ],
  };

  it("reads the thread's turns back oldest first, the reply's text and a failed turn's error; the latest turn's jobs; send launches one turn on the thread", async () => {
    const { client, calls } = fakeClient(answers);
    const h = await renderHook(() => useAssistant(), { client });
    await until(() => h.result().messages.length === 4 && h.result().jobs.length === 1, "the thread and its jobs");
    assert.deepEqual(
      h.result().messages.map((m) => [m.role, m.runId, m.text, m.status]),
      [["user", "1", "hi", "done"], ["assistant", "1", "boom", "error"], ["user", "3", "draw a plan", "done"], ["assistant", "3", "Started it.", "done"]],
      "the other thread is left out",
    );
    assert.deepEqual(h.result().jobs, [{ job: "app/canvas/j1", runId: "77", workflow: "builder" }]);
    assert.deepEqual(calls[0], { type: "run/list", config: { workflow: "orchestrator", limit: 10 } });
    assert.equal(calls.filter((c) => c.type === "run/launch").length, 0, "nothing launches on its own");
    await act(async () => { await h.result().send("and now?"); });
    assert.deepEqual(calls.find((c) => c.type === "run/launch"), { type: "run/launch", config: { workflow: "orchestrator", input: { prompt: "and now?", session: "assistant" } } });
    await h.unmount();
  });

  it("assistantJobs reads job/start and job/continue calls that came back with a job, each with the workflow the launch returned", () => {
    assert.deepEqual(assistantJobs(undefined), []);
    assert.deepEqual(
      assistantJobs([
        { type: "step.end", path: "o/t/001-job_continue", stepType: "tool:job_continue", output: JSON.stringify({ job: "app/c/j", runId: "5" }) },
        { type: "step.end", path: "o/t/002-job_start", stepType: "tool:job_start", output: "Error: job_busy: job \"x\" has a run in flight" },
        { type: "step.end", path: "o/t/003-job_start", stepType: "tool:job_start", output: JSON.stringify({ job: "app/c/k", runId: "6", callback: false }) },
        { type: "step.end", path: "o/t/004-job_continue", stepType: "tool:job_continue", output: JSON.stringify({ job: "app/c/b", runId: "8", callback: true, workflow: "builder" }) },
      ]),
      // A continue logged before job/continue returned its workflow names none.
      [{ job: "app/c/j", runId: "5" }, { job: "app/c/k", runId: "6", workflow: "job" }, { job: "app/c/b", runId: "8", workflow: "builder" }],
    );
  });

  it("assistantJobs reads the orchestrator's own `job/start` step too (the job its reply's `start` asked for), never its launch journal", () => {
    assert.deepEqual(
      assistantJobs([
        { type: "step.start", path: "orchestrator/started", stepType: "job/start", input: { prompt: "p", title: "Plan", workflow: "builder" } },
        // job/start journals its launch (no stepType), so a resume launches once.
        { type: "step.end", path: "orchestrator/started#launch", output: { job: "app/c/k", runId: "6", callback: true } },
        { type: "step.end", path: "orchestrator/started", stepType: "job/start", output: { job: "app/c/k", runId: "6", callback: true } },
        { type: "step.start", path: "orchestrator/again", stepType: "job/start", input: { prompt: "q", title: "Q" } },
        { type: "step.end", path: "orchestrator/again", stepType: "job/start", output: { job: "app/c/m", runId: "7", callback: true } },
      ]),
      [{ job: "app/c/k", runId: "6", workflow: "builder" }, { job: "app/c/m", runId: "7", workflow: "job" }],
    );
  });

  it("assistantJobs still reads a log from before the tool names lost their slash, with object outputs", () => {
    assert.deepEqual(
      assistantJobs([{ type: "step.end", path: "o/t/001-job_start", stepType: "tool:job/start", output: { job: "app/c/k", runId: "6" } }]),
      [{ job: "app/c/k", runId: "6", workflow: "job" }],
    );
  });
});

describe("the live feeds (plans/live-feeds.md)", () => {
  it("useJobUpdates reads the job's history, then waits on the cursor; the newest state of each thing, latest(kind)", async () => {
    const answers: Array<Record<string, unknown>> = [
      { job: "j", cursor: "e.2", updates: [
        { event: "job.update", job: "j", at: "t1", kind: "status", id: "r1", title: "Drafting round 1" },
        { event: "job.update", job: "j", at: "t2", kind: "image", url: "/jobs/j/files/shots/001.png", state: "done" },
      ] },
      { job: "j", cursor: "e.3", updates: [{ event: "job.update", job: "j", at: "t3", kind: "status", id: "r1", title: "Drafting round 2" }] },
    ];
    let n = 0;
    const { client, calls } = fakeClient({
      "job/updates": () => answers[n++] ?? new Promise(() => {}), // then hold, as the server would
    });
    const h = await renderHook(() => useJobUpdates("j"), { client });
    await until(() => h.result().latest("status")?.title === "Drafting round 2", "the second answer");
    assert.deepEqual(h.result().updates.map((u) => [u.kind, u.title ?? u.url]), [["image", "/jobs/j/files/shots/001.png"], ["status", "Drafting round 2"]]);
    assert.deepEqual(calls[0], { type: "job/updates", config: { job: "j" } }, "the first read takes the history at once");
    assert.deepEqual(calls[1], { type: "job/updates", config: { job: "j", since: "e.2", wait: FEED_WAIT_MS } });
    assert.deepEqual(calls[2], { type: "job/updates", config: { job: "j", since: "e.3", wait: FEED_WAIT_MS } });
    await h.unmount();
  });

  it("useJobUpdates on a reset starts over from what the answer holds", async () => {
    const answers: Array<Record<string, unknown>> = [
      { job: "j", cursor: "e.1", updates: [{ event: "job.update", job: "j", at: "t1", kind: "image", url: "/a.png" }] },
      { job: "j", cursor: "f.1", reset: true, updates: [{ event: "job.update", job: "j", at: "t2", kind: "image", url: "/b.png" }] },
    ];
    let n = 0;
    const { client } = fakeClient({ "job/updates": () => answers[n++] ?? new Promise(() => {}) });
    const h = await renderHook(() => useJobUpdates("j"), { client });
    await until(() => h.result().updates[0]?.url === "/b.png", "the reset");
    assert.equal(h.result().updates.length, 1);
    await h.unmount();
  });

  it("useGraphChanges starts from now and bumps rev for each answer with writes", async () => {
    const answers: Array<Record<string, unknown>> = [
      { cursor: "e.9", changes: [] },
      { cursor: "e.11", changes: [{ kind: "node", op: "created", ref_id: "o1", node_type: "Option", at: "t" }] },
    ];
    let n = 0;
    const { client, calls } = fakeClient({ "graph/changes": () => answers[n++] ?? new Promise(() => {}) });
    const h = await renderHook(() => useGraphChanges(["Option", "Question"]), { client });
    await until(() => h.result().rev === 1, "the first write");
    assert.deepEqual(h.result().changes.map((c) => c.ref_id), ["o1"]);
    assert.deepEqual(calls[0], { type: "graph/changes", config: { types: ["Option", "Question"], since: "now" } });
    assert.deepEqual(calls[1], { type: "graph/changes", config: { types: ["Option", "Question"], since: "e.9", wait: FEED_WAIT_MS } });
    await h.unmount();
  });
});

describe("useAppState: what this viewer's page remembers", () => {
  /** A client for an app, answering app/state like the server: a merge. */
  function stateClient(initial: Record<string, unknown> = {}, opts: { fail?: string } = {}) {
    let server = { ...initial };
    const { client: base, calls } = fakeClient({
      [APP_STATE_STEP]: (c) => {
        if (opts.fail) throw new Error(opts.fail);
        for (const [k, v] of Object.entries((c.config?.set ?? {}) as Record<string, unknown>)) {
          if (v === null) delete server[k];
          else server[k] = v;
        }
        return { state: { ...server } };
      },
    });
    const client: StrutClient = { run: base.run, app: { name: "bench", version: "v1" } };
    return { client, calls, server: () => server };
  }

  it("reads the viewer's state once, shows a set at once and sends every key set meanwhile in one call", async () => {
    const { client, calls, server } = stateClient({ tab: "graph" });
    const h = await renderHook(() => ({ tab: useAppState("tab", "runs"), draft: useAppState("draft", ""), again: useAppState("tab", "x") }), { client });
    await until(() => h.result().tab[2].loaded, "the read");
    assert.deepEqual(calls, [{ type: APP_STATE_STEP, config: {} }], "one read for every hook");
    assert.equal(h.result().tab[0], "graph");
    assert.equal(h.result().draft[0], "", "initial for a key never set");
    await act(async () => {
      h.result().draft[1]("h");
      h.result().draft[1]((d) => d + "i");
      h.result().tab[1]("runs");
    });
    assert.deepEqual([h.result().draft[0], h.result().tab[0], h.result().again[0]], ["hi", "runs", "runs"], "at once, in every hook on the key");
    assert.equal(calls.length, 1, "nothing sent yet");
    await until(() => calls.length === 2, "the write", APP_STATE_WRITE_MS + 2000);
    assert.deepEqual(calls[1], { type: APP_STATE_STEP, config: { set: { draft: "hi", tab: "runs" } } });
    await act(async () => { h.result().draft[1](undefined as unknown as string); });
    await until(() => calls.length === 3, "the removal", APP_STATE_WRITE_MS + 2000);
    assert.deepEqual(calls[2]!.config, { set: { draft: null } }, "undefined removes the key");
    assert.deepEqual(server(), { tab: "runs" });
    assert.equal(h.result().draft[0], "");
    await h.unmount();
  });

  it("a set before the read lands is kept over it", async () => {
    const { client, calls } = stateClient({ tab: "graph" });
    const h = await renderHook(() => useAppState("tab", "runs"), { client });
    await act(async () => { h.result()[1]("mine"); });
    await until(() => h.result()[2].loaded, "the read");
    assert.equal(h.result()[0], "mine");
    await until(() => calls.length === 2, "the write", APP_STATE_WRITE_MS + 2000);
    assert.equal(h.result()[0], "mine");
    await h.unmount();
  });

  it("a refused call is the hook's error, and the value the page set stays", async () => {
    const { client, calls } = stateClient({}, { fail: "app/state: over the 256 KB cap" });
    const h = await renderHook(() => useAppState("big", "a"), { client });
    await until(() => h.result()[2].loaded, "the read");
    assert.match(h.result()[2].error?.message ?? "", /256 KB/);
    await act(async () => { h.result()[1]("b"); });
    await until(() => calls.length === 2, "the write", APP_STATE_WRITE_MS + 2000);
    await act(async () => { await sleep(10); });
    assert.match(h.result()[2].error?.message ?? "", /256 KB/);
    assert.equal(h.result()[0], "b");
    await h.unmount();
  });

  it("under a host's own client (no app identity) nothing is sent and the value lasts the page's life", async () => {
    const { client, calls } = fakeClient();
    const h = await renderHook(() => useAppState("tab", "runs"), { client });
    await until(() => h.result()[2].loaded, "loaded");
    await act(async () => { h.result()[1]("graph"); });
    await sleep(APP_STATE_WRITE_MS + 100);
    assert.equal(h.result()[0], "graph");
    assert.deepEqual(calls, []);
    await h.unmount();
  });

  it("flushes pending writes immediately when the page becomes hidden (mobile app switch)", async () => {
    const { client, calls } = stateClient();
    const h = await renderHook(() => useAppState("draft", ""), { client });
    await until(() => h.result()[2].loaded, "the read");
    await act(async () => { h.result()[1]("hello"); });
    assert.equal(calls.length, 1, "debounced while visible");
    const desc = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      // Well inside the batch delay, so only the hidden page can have sent it.
      await until(() => calls.length === 2, "flushed on hidden", APP_STATE_WRITE_MS / 5);
      assert.deepEqual(calls[1], { type: APP_STATE_STEP, config: { set: { draft: "hello" } } });
    } finally {
      if (desc) Object.defineProperty(document, "visibilityState", desc);
      else delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    await h.unmount();
  });

  it("flush() sends pending writes immediately without waiting for the batch delay", async () => {
    const { client, calls, server } = stateClient();
    const h = await renderHook(() => useAppState("model", ""), { client });
    await until(() => h.result()[2].loaded, "the read");
    await act(async () => {
      h.result()[1]("anthropic/claude-opus-5-5");
      h.result()[2].flush();
    });
    // Well inside APP_STATE_WRITE_MS: flush() sent it right away.
    await until(() => calls.length === 2, "flushed immediately", APP_STATE_WRITE_MS / 5);
    assert.deepEqual(calls[1], { type: APP_STATE_STEP, config: { set: { model: "anthropic/claude-opus-5-5" } } });
    assert.deepEqual(server(), { model: "anthropic/claude-opus-5-5" });
    await h.unmount();
  });

  it("re-reads server state when the page becomes visible again (cross-tab updates and transient load recovery)", async () => {
    let fail = true;
    const remote: Record<string, unknown> = { model: "anthropic/claude-opus-5-5", effort: "high" };
    const { client: base, calls } = fakeClient({
      [APP_STATE_STEP]: (c) => {
        if (fail) throw new Error("transient network blip");
        for (const [k, v] of Object.entries((c.config?.set ?? {}) as Record<string, unknown>)) {
          if (v === null) delete remote[k];
          else remote[k] = v;
        }
        return { state: { ...remote } };
      },
    });
    const client: StrutClient = { run: base.run, app: { name: "bench", version: "v1" } };
    const h = await renderHook(() => ({ model: useAppState("model", ""), effort: useAppState("effort", "medium") }), { client });
    await until(() => h.result().model[2].loaded, "initial read settled");
    assert.equal(h.result().model[0], "", "fallback after failed initial read");
    assert.equal(h.result().effort[0], "medium");
    assert.match(h.result().model[2].error?.message ?? "", /transient/);

    // Recover on visibilitychange -> visible.
    fail = false;
    const desc = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      await until(() => h.result().model[0] === "anthropic/claude-opus-5-5", "recovered on visible");
      assert.equal(h.result().effort[0], "high");
      assert.equal(h.result().model[2].error, null);

      // Another tab updates both keys on the server; returning to this tab picks them up.
      remote.model = "google/gemini-4-neon";
      remote.effort = "xhigh";
      document.dispatchEvent(new Event("visibilitychange"));
      await until(() => h.result().model[0] === "google/gemini-4-neon" && h.result().effort[0] === "xhigh", "refreshed on visible");
      assert.equal(calls.length, 3);
    } finally {
      if (desc) Object.defineProperty(document, "visibilityState", desc);
      else delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    await h.unmount();
  });
});

describe("the live helpers", () => {
  it("know a terminal status and a terminal event", () => {
    assert.equal(isInFlight({ status: "running" }), true);
    assert.equal(isInFlight({ status: "paused" }), true);
    assert.equal(isInFlight({ status: "success" }), false);
    assert.equal(isInFlight({ status: "error" }), false);
    assert.equal(isInFlight({ status: "cancelled" }), false);
    assert.equal(isInFlight(undefined), false);
    assert.equal(anyInFlight([{ status: "success" }, { status: "running" }]), true);
    assert.equal(anyInFlight([{ status: "success" }]), false);
    assert.equal(eventsSettled([{ type: "run.start" }]), false);
    assert.equal(eventsSettled([{ type: "run.start" }, { type: "run.error" }]), true);
    assert.equal(eventsSettled(undefined), false);
  });
});


after(() => teardownDom());

/** The package the test page names (`worker:` in its app.yaml), and its worker steps. */
const WORK = "acme/work";
const TASK_STEPS = workerSteps(WORK);

describe("a worker's page", () => {
  let workerMeta: HTMLMetaElement;
  beforeEach(() => {
    workerMeta = document.createElement("meta");
    workerMeta.setAttribute("name", WORKER_META);
    workerMeta.setAttribute("content", WORK);
    document.head.appendChild(workerMeta);
  });
  afterEach(() => workerMeta.remove());

  const TASK = { lease: "l1", type: "pet-match", show: { guess: "dog" }, files: ["found.jpg"], expires: Date.now() + 600_000, answer: { type: "object" } };
  const setVisibility = (state: "hidden" | "visible") => {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  };

  it("useTask holds one task/next at a time, none while the page is hidden; submit lets the task go and asks again", async () => {
    const answers: unknown[] = [{ none: true }, TASK];
    let inFlight = 0;
    let most = 0;
    const { client, calls } = fakeClient({
      [TASK_STEPS.next]: async () => {
        inFlight++;
        most = Math.max(most, inFlight);
        const a = answers.shift();
        if (a === undefined) return new Promise(() => {}); // held, as the server would
        await sleep(5);
        inFlight--;
        return a;
      },
      [TASK_STEPS.submit]: () => ({ ok: true }),
    });
    setVisibility("hidden");
    try {
      const h = await renderHook(() => useTask(), { client });
      await act(async () => { await sleep(30); });
      assert.equal(calls.length, 0, "nothing asked while hidden");
      setVisibility("visible");
      await until(() => h.result().task?.lease === "l1", "the task");
      assert.equal(h.result().status, "working");
      assert.deepEqual(calls.slice(0, 2), [{ type: "acme/work/next", config: {} }, { type: "acme/work/next", config: { wait: TASK_WAIT_S } }], "the first answered at once, the next held");
      assert.equal(most, 1, "one held call at a time");
      await act(async () => { await h.result().submit({ same: true }); });
      assert.deepEqual(calls[2], { type: "acme/work/submit", config: { lease: "l1", answer: { same: true } } });
      assert.equal(h.result().task, null);
      await until(() => calls.length === 4, "the next ask");
      assert.deepEqual(calls[3], { type: "acme/work/next", config: {} }, "after a task, the first ask answers at once again");
      assert.equal(h.result().status, "waiting");
      assert.equal(h.result().empty, false, "loading, not empty, until the server says none");
      await h.unmount();
    } finally {
      setVisibility("visible");
    }
  });

  it("useTask is empty only once the server says there is no task: loading until then", async () => {
    let answer!: (a: unknown) => void;
    let nexts = 0;
    const { client, calls } = fakeClient({
      [TASK_STEPS.next]: () => (nexts++ === 0 ? new Promise((resolve) => { answer = resolve; }) : new Promise(() => {})),
    });
    const h = await renderHook(() => useTask(), { client });
    await until(() => calls.length === 1, "the first ask");
    assert.equal(h.result().status, "waiting");
    assert.equal(h.result().empty, false, "asked, not yet answered");
    await act(async () => { answer({ none: true }); });
    await until(() => h.result().empty, "the server said none");
    await until(() => calls.length === 2, "then held");
    assert.deepEqual(calls.map((c) => c.config), [{}, { wait: TASK_WAIT_S }]);
    await h.unmount();
  });

  it("submit with files sends them as the answer's attachments, the chat's shape (plans/human-steps.md §5.6)", async () => {
    let nexts = 0;
    const { client, calls } = fakeClient({
      [TASK_STEPS.next]: () => (nexts++ === 0 ? { ...TASK, attachments: { max: 1, min: 1, types: ["image/*"] } } : new Promise(() => {})),
      [TASK_STEPS.submit]: () => ({ ok: true }),
    });
    const h = await renderHook(() => useTask(), { client });
    await until(() => h.result().task?.lease === "l1", "the task");
    assert.deepEqual(h.result().task?.attachments, { max: 1, min: 1, types: ["image/*"] }, "what the type takes");
    const photo = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2])], "page 1.jpg", { type: "image/jpeg" });
    await act(async () => { await h.result().submit({ pages: 1 }, [photo]); });
    assert.deepEqual(calls.find((c) => c.type === "acme/work/submit"), {
      type: "acme/work/submit",
      config: { lease: "l1", answer: { pages: 1 }, attachments: [{ name: "page 1.jpg", mediaType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString("base64") }] },
    });
    await h.unmount();
  });

  it("a bad answer keeps the task; a lease that is gone drops it and asks again; a worker not active is `inactive`", async () => {
    let answer: "bad" | "gone" = "bad";
    let nexts = 0;
    const { client } = fakeClient({
      [TASK_STEPS.next]: () => (nexts++ === 0 ? TASK : new Promise(() => {})),
      [TASK_STEPS.submit]: () => {
        throw new Error(answer === "bad" ? "bad_answer: same is required" : "lease_expired: the time to answer this task ran out");
      },
    });
    const h = await renderHook(() => useTask("pet-match"), { client });
    await until(() => h.result().task !== null, "the task");
    await act(async () => { await assert.rejects(h.result().submit({}), /bad_answer/); });
    assert.equal(h.result().task?.lease, "l1", "kept: the worker fixes the answer");
    assert.equal(taskErrorCode(h.result().error), "bad_answer");
    answer = "gone";
    await act(async () => { await assert.rejects(h.result().submit({ same: true }), /lease_expired/); });
    assert.equal(h.result().task, null);
    await until(() => nexts === 2, "asked again");
    await h.unmount();

    const { client: idle, calls } = fakeClient({ [TASK_STEPS.next]: () => { throw new Error("not_active: you have no task types yet; an admin decides who takes tasks here"); } });
    const i = await renderHook(() => useTask(), { client: idle });
    await until(() => i.result().status === "inactive", "inactive");
    await act(async () => { await sleep(50); });
    assert.equal(calls.length, 1, "it waits before asking again");
    await i.unmount();
  });

  it("an answer reads useWorker again, so its balance moves as the answer goes in (plans/human-steps.md §8.1)", async () => {
    let held = 0;
    let nexts = 0;
    const { client, calls } = fakeClient({
      [TASK_STEPS.next]: () => (nexts++ === 0 ? { ...TASK, payMsat: 21_000 } : new Promise(() => {})),
      [TASK_STEPS.submit]: () => {
        held += 21_000;
        return { ok: true };
      },
      [TASK_STEPS.me]: () => ({ actor: "p256:ab", status: "active", types: [{ name: "pet-match", app: "workers", payMsat: 21_000 }], balance: { totalMsat: held, heldMsat: held, withdrawableMsat: 0 } }),
    });
    const h = await renderHook(() => ({ t: useTask(), me: useWorker() }), { client });
    await until(() => h.result().t.task !== null && h.result().me.data !== undefined, "a task and the worker");
    assert.equal(h.result().t.task!.payMsat, 21_000);
    assert.equal(h.result().me.data!.balance.heldMsat, 0);
    await act(async () => { await h.result().t.submit({ same: true }); });
    await until(() => h.result().me.data?.balance.heldMsat === 21_000, "the balance read again");
    assert.equal(calls.filter((c) => c.type === "acme/work/me").length, 2);
    await h.unmount();
  });

  it("useWithdraw asks task/withdraw for an amount, reads useWorker again, then every 5 s while a payout is on its way", async () => {
    let out: Record<string, unknown> | undefined;
    const { client, calls } = fakeClient({
      [TASK_STEPS.me]: () => ({
        actor: "secp:ab", status: "active", types: [], balance: { totalMsat: 0, heldMsat: 0, withdrawableMsat: 0 },
        payout: { on: true, minMsat: 1_000_000, dayLeftMsat: 9e9, maxMsat: 5_000_000, ...(out ? { out } : {}) },
      }),
      [TASK_STEPS.withdraw]: (c) => {
        if (c.config?.msat === 1) throw new Error("below_minimum: the least is 1000 sats");
        out = { key: "k1", msat: c.config?.msat, maxFeeMsat: 25_000, at: 1, stale: false };
        return { state: "pending", msat: c.config?.msat, feeMsat: 0, maxFeeMsat: 25_000 };
      },
    });
    const h = await renderHook(() => ({ w: useWithdraw(), me: useWorker() }), { client });
    await until(() => h.result().me.data?.payout?.on === true, "the worker's payout");
    assert.equal(h.result().me.data!.payout!.out, undefined);
    await assert.rejects(async () => { await act(async () => { await h.result().w.withdraw(1); }); }, /below_minimum/);
    await until(() => h.result().w.status === "error", "the refusal");
    assert.match(h.result().w.error!.message, /below_minimum/);
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      await act(async () => { await h.result().w.withdraw(2_000_000); });
      assert.deepEqual(calls.filter((c) => c.type === TASK_STEPS.withdraw).at(-1)!.config, { msat: 2_000_000 });
      assert.equal(h.result().w.status, "idle");
      await until(() => h.result().me.data?.payout?.out !== undefined, "the payout on its way, read again");
      const reads = calls.filter((c) => c.type === TASK_STEPS.me).length;
      await act(async () => { mock.timers.tick(5_000); });
      await until(() => calls.filter((c) => c.type === TASK_STEPS.me).length > reads, "read again after 5 s");
      out = undefined;
      await act(async () => { mock.timers.tick(5_000); });
      await until(() => h.result().me.data?.payout?.out === undefined, "the payout settled");
      const done = calls.filter((c) => c.type === TASK_STEPS.me).length;
      await act(async () => { mock.timers.tick(20_000); });
      await sleep(20);
      assert.equal(calls.filter((c) => c.type === TASK_STEPS.me).length, done, "no more reads once nothing is on its way");
    } finally {
      mock.timers.reset();
    }
    await h.unmount();
  });

  it("an invite link's token (the page's tool input `invite`) goes with task/me and task/next, so its worker is given the work (plans/human-steps.md §5.8)", async () => {
    const host = createStaticHost({});
    const { client, calls } = fakeClient({
      [TASK_STEPS.me]: () => ({ actor: "p256:ab", status: "active", types: [] }),
      // Held a moment before "none", as the server holds it (`wait`).
      [TASK_STEPS.next]: () => new Promise((resolve) => setTimeout(() => resolve({ none: true }), 30)),
    });
    const h = await renderHook(() => ({ me: useWorker(), t: useTask() }), { client, host });
    await until(() => calls.some((c) => c.type === "acme/work/me") && calls.some((c) => c.type === "acme/work/next"), "asked without one");
    assert.deepEqual(calls.find((c) => c.type === "acme/work/me")!.config, {}, "no invite: nothing sent");
    assert.equal((calls.find((c) => c.type === "acme/work/next")!.config as { invite?: string }).invite, undefined);
    await act(async () => { host.setToolInput({ invite: "strut-invite.x.y" }); });
    await until(() => calls.filter((c) => c.type === "acme/work/me").length >= 2 && calls.some((c) => (c.config as { invite?: string } | undefined)?.invite && c.type === "acme/work/next"), "asked with it");
    assert.deepEqual(calls.filter((c) => c.type === "acme/work/me").at(-1)!.config, { invite: "strut-invite.x.y" });
    assert.equal((calls.filter((c) => c.type === "acme/work/next").at(-1)!.config as { invite?: string }).invite, "strut-invite.x.y");
    await h.unmount();
  });

  it("useWorker is task/me; useTaskFile reads one of the task's files through its lease, nothing without a task", async () => {
    const { client, calls } = fakeClient({
      [TASK_STEPS.me]: () => ({ actor: "p256:ab", status: "active", types: [{ name: "pet-match", app: "workers" }] }),
      [TASK_STEPS.file]: (c) => ({ path: c.config?.path, mediaType: "text/plain", bytes: 2, text: "hi" }),
    });
    const h = await renderHook(() => ({ me: useWorker(), file: useTaskFile(TASK, "found.jpg"), none: useTaskFile(null, "found.jpg") }), { client });
    await until(() => h.result().me.data !== undefined && h.result().file.data !== undefined, "both");
    assert.equal(h.result().me.data!.status, "active");
    assert.equal(h.result().file.data!.text, "hi");
    assert.equal(h.result().none.fetchStatus, "idle");
    assert.deepEqual(calls.map((c) => c.type).sort(), ["acme/work/file", "acme/work/me"]);
    assert.deepEqual(calls.find((c) => c.type === "acme/work/file")!.config, { lease: "l1", path: "found.jpg" });
    await h.unmount();
  });

  it("useTaskFileUrl: where the page loads file links, the file's own link (its small copy asked for); elsewhere, or from a server that answers the file, a blob: URL", async () => {
    const LINK = "/public/files/run-1/tasks/t1/found.jpg?u=1&t=x";
    const linked = fakeClient({ [TASK_STEPS.file]: (c) => ({ path: c.config?.path, mediaType: "image/jpeg", url: LINK, small: `${LINK}&size=small` }) });
    const old = fakeClient({ [TASK_STEPS.file]: (c) => ({ path: c.config?.path, mediaType: "image/jpeg", bytes: 2, base64: "aGk=" }) });
    // No meta: the page loads no link, so it asks for none.
    assert.equal(fileLinkUrl(LINK), undefined);
    const before = await renderHook(() => useTaskFileUrl(TASK, "found.jpg"), { client: old.client });
    await until(() => before.result().url !== null, "a blob URL");
    assert.match(before.result().url!, /^blob:/);
    assert.deepEqual(old.calls[0]!.config, { lease: "l1", path: "found.jpg" });
    await before.unmount();
    const meta = document.createElement("meta");
    meta.setAttribute("name", FILES_META);
    meta.setAttribute("content", "https://box.example/lab/public/files/");
    document.head.appendChild(meta);
    try {
      assert.equal(fileLinkUrl(LINK), "https://box.example/lab/public/files/run-1/tasks/t1/found.jpg?u=1&t=x");
      assert.equal(fileLinkUrl("https://elsewhere.example/x.jpg"), undefined, "only a link strut handed out");
      const h = await renderHook(() => ({ full: useTaskFileUrl(TASK, "found.jpg"), small: useTaskFileUrl(TASK, "found.jpg", { small: true }) }), { client: linked.client });
      await until(() => h.result().full.url !== null && h.result().small.url !== null, "links");
      assert.equal(h.result().full.url, "https://box.example/lab/public/files/run-1/tasks/t1/found.jpg?u=1&t=x");
      assert.equal(h.result().small.url, "https://box.example/lab/public/files/run-1/tasks/t1/found.jpg?u=1&t=x&size=small");
      assert.deepEqual(linked.calls[0]!.config, { lease: "l1", path: "found.jpg", link: true });
      assert.equal(linked.calls.length, 1, "one ask, both sizes");
      await h.unmount();
      // A server or package from before links answers the file itself: shown as before.
      const fallback = fakeClient({ [TASK_STEPS.file]: (c) => ({ path: c.config?.path, mediaType: "image/jpeg", bytes: 2, base64: "aGk=" }) });
      const f = await renderHook(() => useTaskFileUrl(TASK, "found.jpg", { small: true }), { client: fallback.client });
      await until(() => f.result().url !== null, "a blob URL");
      assert.match(f.result().url!, /^blob:/);
      await f.unmount();
    } finally {
      meta.remove();
    }
  });

  it("a page names its package (`worker:`, its document's meta) and every hook calls that package's worker steps; a page that names none has none", async () => {
    assert.deepEqual([workerSteps("acme/work").next, workerSteps(" acme/work ").withdraw], ["acme/work/next", "acme/work/withdraw"]);
    assert.throws(() => workerSteps(""), /^Error: no_worker: this page names no package for its worker steps/);
    assert.throws(() => workerSteps(undefined), /no_worker:/);
    assert.equal(workerPackage(), "acme/work");
    const { client, calls } = fakeClient({
      "acme/work/me": () => ({ actor: "p256:ab", status: "active", types: [], balance: { totalMsat: 0, heldMsat: 0, withdrawableMsat: 0 } }),
      "acme/work/next": () => TASK,
      "acme/work/file": () => ({ path: "found.jpg", mediaType: "text/plain", bytes: 2, text: "hi" }),
      "acme/work/history": () => ({ items: [] }),
      "acme/work/submit": () => ({ ok: true }),
    });
    const h = await renderHook(() => ({ steps: useWorkerSteps(), me: useWorker(), work: useTask(), file: useTaskFile(TASK, "found.jpg"), history: useTaskHistory() }), { client });
    await until(() => !!h.result().work.task && h.result().me.data !== undefined && h.result().file.data !== undefined && h.result().history.data !== undefined, "all four");
    assert.equal(h.result().steps.skip, "acme/work/skip");
    await h.result().work.submit({ guess: "dog" });
    assert.deepEqual([...new Set(calls.map((c) => c.type))].sort(), ["acme/work/file", "acme/work/history", "acme/work/me", "acme/work/next", "acme/work/submit"]);
    await h.unmount();
    workerMeta.remove();
    assert.equal(workerPackage(), undefined);
  });

  it("useTaskHistory is task/history; a skip reads it and useWorker again, as an answer does", async () => {
    let nexts = 0;
    let skipped = 0;
    const { client, calls } = fakeClient({
      [TASK_STEPS.next]: () => (nexts++ === 0 ? TASK : new Promise(() => {})),
      [TASK_STEPS.skip]: () => {
        skipped++;
        return { ok: true };
      },
      [TASK_STEPS.me]: () => ({ actor: "p256:ab", status: "active", types: [{ name: "pet-match", app: "workers", payMsat: 0, qualifying: false, standing: false, waiting: 1 - skipped }], balance: { totalMsat: 0, heldMsat: 0, withdrawableMsat: 0 } }),
      [TASK_STEPS.history]: () => ({ items: skipped ? [{ lease: "l1", type: "pet-match", taken: 1, closed: 2, status: "skipped" }] : [] }),
    });
    const h = await renderHook(() => ({ t: useTask(), me: useWorker(), history: useTaskHistory() }), { client });
    await until(() => h.result().t.task !== null && h.result().history.data !== undefined && h.result().me.data !== undefined, "a task, the worker and the history");
    assert.deepEqual(h.result().history.data!.items, []);
    await act(async () => { await h.result().t.skip(); });
    await until(() => h.result().history.data?.items.length === 1, "the history read again");
    await until(() => h.result().me.data?.types[0]?.waiting === 0, "the counts read again");
    assert.equal(h.result().history.data!.items[0]!.status, "skipped");
    assert.equal(calls.filter((c) => c.type === "acme/work/history").length, 2);
    await h.unmount();
  });

  it("useOpenTasks lists the tasks to pick from, and useTask(type, { task }) takes the one picked and no other: asked once, never waited for, read again after an answer", async () => {
    const open = [
      { task: "t1", type: "errand", show: { ask: "hang a poster" }, payMsat: 500_000 },
      { task: "t2", type: "errand", show: { ask: "photo the menu" }, payMsat: 500_000 },
    ];
    let lists = 0;
    const { client, calls } = fakeClient({
      [TASK_STEPS.list]: () => ({ tasks: lists++ === 0 ? open : open.slice(0, 1) }),
      [TASK_STEPS.next]: (c) => (c.config?.task === "t2" ? { ...TASK, lease: "l2", type: "errand", show: open[1]!.show } : { none: true }),
      [TASK_STEPS.submit]: () => ({ ok: true }),
    });
    let picked: string | undefined;
    const h = await renderHook(() => ({ open: useOpenTasks("errand"), t: useTask("errand", { enabled: !!picked, task: picked }) }), { client });
    await until(() => h.result().open.data !== undefined, "the list");
    assert.deepEqual(h.result().open.data, { tasks: open });
    assert.deepEqual(calls, [{ type: "acme/work/list", config: { type: "errand" } }], "nothing is taken by listing");

    // The viewer picks the second: that one, with no wait.
    picked = "t2";
    await h.rerender();
    await until(() => h.result().t.task?.lease === "l2", "the picked task");
    assert.deepEqual(calls[1], { type: "acme/work/next", config: { type: "errand", task: "t2" } });
    await act(async () => { await h.result().t.submit({ same: true }); });
    await until(() => h.result().t.empty, "answered: nothing more of it");
    await until(() => h.result().open.data?.tasks.length === 1, "the list is read again");
    assert.deepEqual(calls.filter((c) => c.type === "acme/work/next").length, 1, "the picked task is never asked for again, and no other is taken");

    // One that cannot be theirs: empty at once, and not asked again.
    picked = "t1";
    await h.rerender();
    await until(() => h.result().t.empty && calls.filter((c) => c.type === "acme/work/next").length === 2, "none");
    await act(async () => { await sleep(30); });
    assert.deepEqual(calls.filter((c) => c.type === "acme/work/next").map((c) => c.config), [{ type: "errand", task: "t2" }, { type: "errand", task: "t1" }]);
    assert.equal(h.result().t.task, null);
    await h.unmount();
  });

  it("useKept lists the type's kept tasks, starts one, saves files to it as they go, and hands it in; useKeptTask shows a save with no second read", async () => {
    const END = 8_640_000_000_000_000;
    const file = (name: string) => ({ name, mediaType: "image/jpeg", size: 3, path: `tasks/t1/${name}` });
    let files = [file("p1.jpg")];
    let handedIn = false;
    const item = () => ({ lease: "k1", type: "scan", taken: 1, status: handedIn ? "submitted" : "open", kept: { count: files.length, first: files[0], files } });
    const { client, calls } = fakeClient({
      [TASK_STEPS.history]: (c) => ({ items: c.config?.lease ? [item()] : [item(), { lease: "x1", type: "other", taken: 2, status: "open", kept: { count: 0 } }, { lease: "y1", type: "scan", taken: 3, status: "submitted" }] }),
      [TASK_STEPS.next]: () => ({ ...TASK, lease: "k2", type: "scan", expires: END, kept: true, saved: { files: [] } }),
      [TASK_STEPS.save]: (c) => {
        const add = (c.config?.add as Array<{ name: string; at?: number }> | undefined) ?? [];
        const gone = new Set((c.config?.remove as string[] | undefined) ?? []);
        files = files.filter((f) => !gone.has(f.path));
        for (const a of add) files.splice(a.at ?? files.length, 0, file(a.name));
        return { ok: true, files, ...(c.config?.answer ? { answer: c.config.answer } : {}) };
      },
      [TASK_STEPS.submit]: () => ((handedIn = true), { ok: true }),
      [TASK_STEPS.skip]: () => ({ ok: true }),
    });
    const h = await renderHook(() => ({ kept: useKept("scan"), one: useKeptTask("k1") }), { client });
    await until(() => !h.result().kept.loading && h.result().one.data !== undefined, "the list and the task");
    assert.deepEqual(h.result().kept.items.map((i) => i.lease), ["k1"], "this type's kept tasks alone");
    assert.deepEqual(calls.find((c) => c.type === "acme/work/history" && !c.config?.lease)?.config, { kept: true });
    assert.deepEqual(h.result().one.data, { files: [file("p1.jpg")] });

    // A new one: asked for by type, nothing waited for.
    let started: { lease: string; kept?: true } | undefined;
    await act(async () => { started = await h.result().kept.start(); });
    assert.equal(started?.lease, "k2");
    assert.deepEqual(calls.find((c) => c.type === "acme/work/next")?.config, { type: "scan" });

    // A page added, a retake put in the first one's place, the answer so far.
    const reads = calls.filter((c) => c.type === "acme/work/history" && c.config?.lease).length;
    await act(async () => {
      await h.result().kept.save("k1", { add: [new File([new Uint8Array([1, 2, 3])], "p2.jpg", { type: "image/jpeg" })] });
      await h.result().kept.save("k1", { remove: ["tasks/t1/p1.jpg"], add: [{ file: new File([new Uint8Array([4])], "p1b.jpg", { type: "image/jpeg" }), at: 0 }], answer: { title: "On Scanning" } });
    });
    const saves = calls.filter((c) => c.type === "acme/work/save").map((c) => c.config);
    assert.deepEqual(saves[0], { lease: "k1", add: [{ name: "p2.jpg", mediaType: "image/jpeg", data: "AQID" }] });
    assert.deepEqual(saves[1], { lease: "k1", answer: { title: "On Scanning" }, add: [{ name: "p1b.jpg", mediaType: "image/jpeg", data: "BA==", at: 0 }], remove: ["tasks/t1/p1.jpg"] });
    await until(() => h.result().one.data?.files.length === 2 && h.result().one.data?.answer !== undefined, "the save shown");
    assert.deepEqual(h.result().one.data, { answer: { title: "On Scanning" }, files: [file("p1b.jpg"), file("p2.jpg")] });
    assert.equal(calls.filter((c) => c.type === "acme/work/history" && c.config?.lease).length, reads, "what a save answers is shown as it is: no second read of the task");
    assert.deepEqual(h.result().kept.items[0]!.kept, { count: 2, first: file("p1b.jpg"), answer: { title: "On Scanning" }, files: [file("p1b.jpg"), file("p2.jpg")] }, "and on the list");
    assert.equal(calls.filter((c) => c.type === "acme/work/history" && !c.config?.lease).length, 2, "the list was read at the start and after starting one: never for a save");

    // Handed in with what was saved; the list is read again.
    await act(async () => { await h.result().kept.submit("k1"); });
    assert.deepEqual(calls.find((c) => c.type === "acme/work/submit")?.config, { lease: "k1" });
    await until(() => h.result().kept.items[0]?.status === "submitted", "the list read again");
    await act(async () => { await h.result().kept.discard("k2"); });
    assert.deepEqual(calls.find((c) => c.type === "acme/work/skip")?.config, { lease: "k2" });
    await h.unmount();
  });

  it("useTask keeps a kept task in hand: its end of time is no timer", async () => {
    let nexts = 0;
    const { client, calls } = fakeClient({
      [TASK_STEPS.next]: () => (nexts++ === 0 ? { ...TASK, lease: "k1", expires: 8_640_000_000_000_000, kept: true, saved: { files: [] } } : new Promise(() => {})),
    });
    const h = await renderHook(() => useTask("scan"), { client });
    await until(() => h.result().task?.lease === "k1", "the kept task");
    await act(async () => { await sleep(60); });
    assert.equal(h.result().task?.lease, "k1", "still in hand");
    assert.equal(calls.filter((c) => c.type === "acme/work/next").length, 1, "never asked for again");
    await h.unmount();
  });

  it("useTask({ practice: true }) sends practice: true to task/next and returns practice feedback from submit", async () => {
    let nexts = 0;
    const practiceTask = { ...TASK, lease: "p1", payMsat: 0, practice: true as const };
    const { client, calls } = fakeClient({
      [TASK_STEPS.next]: () => (nexts++ === 0 ? practiceTask : new Promise(() => {})),
      [TASK_STEPS.submit]: () => ({
        ok: true,
        practice: { passed: true, expected: { same: true }, explain: { en: "Both photos show the same dog." } },
      }),
      [TASK_STEPS.me]: () => ({
        actor: "p256:ab",
        status: "active",
        completedTasks: 0,
        types: [
          {
            name: "pet-match",
            app: "workers",
            payMsat: 50_000,
            qualifying: false,
            phase: "practicing",
            practice: { done: 0, need: 2, available: 3 },
            intro: { en: "Match the pet in both photos." },
            payOn: "ok",
            standing: false,
            waiting: 0,
          },
        ],
        balance: { totalMsat: 0, heldMsat: 0, withdrawableMsat: 0 },
      }),
      [TASK_STEPS.history]: () => ({
        items: [
          {
            lease: "c1",
            type: "pet-match",
            taken: 1,
            closed: 2,
            status: "submitted",
            feedback: { kind: "check", passed: false, explain: { en: "Check the ear markings." } },
          },
        ],
      }),
    });
    const h = await renderHook(() => ({ t: useTask("pet-match", { practice: true }), me: useWorker(), history: useTaskHistory() }), { client });
    await until(() => h.result().t.task !== null && h.result().me.data !== undefined && h.result().history.data !== undefined, "loaded");
    assert.equal(h.result().t.task!.practice, true);
    assert.deepEqual(calls.find((c) => c.type === "acme/work/next")!.config, { type: "pet-match", practice: true });
    assert.equal(h.result().me.data!.completedTasks, 0);
    assert.equal(h.result().me.data!.types[0]!.phase, "practicing");
    assert.equal(h.result().me.data!.types[0]!.practice?.available, 3);
    assert.equal(h.result().history.data!.items[0]!.feedback?.kind, "check");

    let res: Awaited<ReturnType<typeof h.result>>["t"]["submit"] extends (...a: never[]) => Promise<infer R> ? R : never;
    await act(async () => {
      res = await h.result().t.submit({ same: true });
    });
    assert.deepEqual(res!, {
      ok: true,
      practice: { passed: true, expected: { same: true }, explain: { en: "Both photos show the same dog." } },
    });
    await h.unmount();
  });
  it("useWorkerLive follows the worker's channel: a task_updated reads useWorker, the history, the open list and the kept task again; no channel joins nothing", async () => {
    // A host that carries channels: the test pushes what strut would relay.
    const listeners = new Map<string, Set<(s: ChannelState, f?: ChannelFrame) => void>>();
    const channels: ChannelsClient = {
      available: () => true,
      state: () => EMPTY_CHANNEL,
      watch(name, listener) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(listener);
        return () => void listeners.get(name)!.delete(listener);
      },
      send: async () => {},
    };
    const push = (name: string, data: unknown) =>
      act(async () => {
        for (const l of listeners.get(name) ?? []) l(EMPTY_CHANNEL, { op: "message", channel: name, cursor: "e.1", message: { from: { code: "acme/work/verdict" }, data, at: Date.now() } });
      });
    const kept = (lease: string) => ({ items: [{ lease, type: "scan", taken: 1, status: "open", kept: { count: 0, files: [] } }] });
    const live = (channel?: string) =>
      fakeClient({
        [TASK_STEPS.me]: () => ({ actor: "p256:ab", status: "active", types: [], balance: { totalMsat: 0, heldMsat: 0, withdrawableMsat: 0 }, ...(channel ? { channel } : {}) }),
        [TASK_STEPS.history]: (c) => (c.config?.lease ? kept(c.config.lease as string) : { items: [] }),
        [TASK_STEPS.list]: () => ({ tasks: [] }),
      });
    const use = () => {
      const me = useWorker();
      useWorkerLive(me.data?.channel);
      return { me, history: useTaskHistory(), open: useOpenTasks(), k1: useKeptTask("k1"), k2: useKeptTask("k2") };
    };

    const { client, calls } = live("w-1");
    const h = await renderHook(use, { client, channels });
    const reads = () => ({
      me: calls.filter((c) => c.type === "acme/work/me").length,
      history: calls.filter((c) => c.type === "acme/work/history" && !c.config?.lease).length,
      open: calls.filter((c) => c.type === "acme/work/list").length,
      k1: calls.filter((c) => c.config?.lease === "k1").length,
      k2: calls.filter((c) => c.config?.lease === "k2").length,
    });
    await until(() => !!h.result().me.data && !!h.result().history.data && !!h.result().open.data && !!h.result().k1.data && !!h.result().k2.data, "every read");
    assert.deepEqual([...listeners.keys()], ["w-1"], "the channel `me` names, joined");
    assert.deepEqual(reads(), { me: 1, history: 1, open: 1, k1: 1, k2: 1 });

    await push("w-1", { kind: "something_else" });
    await act(async () => { await sleep(30); });
    assert.deepEqual(reads(), { me: 1, history: 1, open: 1, k1: 1, k2: 1 }, "only task_updated reads again");

    await push("w-1", { kind: "task_updated", taskId: "t1", status: "approved", lease: "k1" });
    await until(() => reads().me === 2 && reads().history === 2 && reads().open === 2 && reads().k1 === 2, "read again");
    await act(async () => { await sleep(30); });
    assert.equal(reads().k2, 1, "a lease reads that kept task alone");

    await push("w-1", { kind: "task_updated", status: "cancelled" });
    await until(() => reads().k1 === 3 && reads().k2 === 2 && reads().me === 3, "every kept task read again");

    await h.unmount();
    assert.equal(listeners.get("w-1")!.size, 0, "left on unmount");
    listeners.clear();

    const none = live();
    const n = await renderHook(use, { client: none.client, channels });
    await until(() => !!n.result().me.data, "me");
    await act(async () => { await sleep(30); });
    assert.deepEqual([...listeners.keys()], [], "no channel: nothing joined");
    await n.unmount();
  });
});

describe("useSetLocale", () => {
  it("returns undefined on hosts without strut/locale capability and calls strut/locale/set when supported", async () => {
    const { client } = fakeClient();
    const older = createStaticHost({ locale: "en-US" });
    const hOld = await renderHook(() => ({ locale: useLocale(), setLocale: useSetLocale() }), { client, host: older });
    assert.equal(hOld.result().locale, "en-US");
    assert.equal(hOld.result().setLocale, undefined);
    await hOld.unmount();

    const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let onChanged: ((ctx: { locale?: string }) => void) | undefined;
    const bridgeApp: BridgeApp = {
      getHostContext: () => ({ locale: "en-US" }),
      set onhostcontextchanged(cb) { onChanged = cb; },
      set ontoolinput(_cb) {},
      sendMessage: async () => ({}),
      openLink: async () => ({}),
      requestDisplayMode: async ({ mode }) => ({ mode }),
      getHostCapabilities: () => ({ experimental: { [LOCALE_CAPABILITY]: { v: 1 } } }),
      request: async (req) => {
        sent.push(req);
        onChanged?.({ locale: String(req.params?.["locale"] ?? "") });
        return { locale: req.params?.["locale"] };
      },
    };
    const host = new BridgeHost(bridgeApp);
    host.connected();
    const h = await renderHook(() => ({ locale: useLocale(), setLocale: useSetLocale() }), { client, host: host as unknown as StaticHost });
    assert.equal(h.result().locale, "en-US");
    assert.equal(typeof h.result().setLocale, "function");
    await act(async () => {
      await h.result().setLocale!("zh-Hans");
    });
    assert.deepEqual(sent, [{ method: LOCALE_SET_METHOD, params: { locale: "zh-Hans" } }]);
    assert.equal(h.result().locale, "zh-Hans");
    await h.unmount();
  });
});
