import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { defineStep, type RunEvent, type StepRegistry } from "./core.js";
import { runWorkflow } from "./runner.js";
import { RUN_EVENTS_MAX as KIT_RUN_EVENTS_MAX } from "../kit/src/hooks.js";
import { RUN_EVENTS_MAX, RUN_FILE_MAX_BYTES, RUN_LIST_DEFAULT_LIMIT, RUN_LIST_MAX_LIMIT, RUN_LIST_SCAN_MAX, capEvents, capTranscript, fileResult, hiddenFrom, launchedAt, leftOutTrial, listEntryOf, matchesRunFilter, mediaTypeOf, runsPage, runsPageWhere, sinceMs, workRuns, type RunsCapability } from "./runs.js";
import type { AuthoringCapability } from "./authoring.js";
import { MemoryRunStore } from "./store.js";
import { FileWorkspaceStore, flowFromYaml } from "./workspace.js";
import { createStrut } from "./createStrut.js";

/**
 * The pure parts of the runs capability (src/runs.ts): the list filter,
 * the event cap, the file result, the transcript cap. The capability itself
 * — list / get / events / launch / cancel / workflow / files / transcript
 * over a strut — is driven through `step_run` in src/apps/tools.test.ts;
 * `transcript { full }` on a session thread in src/sessions.test.ts. What
 * one `list` reads of a big workflow is at the end, against a strut.
 */

const ev = (type: RunEvent["type"], path = "wf", extra: Partial<RunEvent> = {}): RunEvent => ({ ts: "2026-10-21T00:00:00.000Z", runId: "1", path, type, ...extra });

describe("runs — the pure parts", () => {
  it("since reads ISO or ms; the filter matches status, automation, job and since (the run id's moment, else startedAt)", () => {
    assert.equal(sinceMs(undefined), undefined);
    assert.equal(sinceMs(""), undefined);
    assert.equal(sinceMs("garbage"), undefined);
    assert.equal(sinceMs(1700000000000), 1700000000000);
    assert.equal(sinceMs("1700000000000"), 1700000000000);
    assert.equal(sinceMs("2026-10-21T00:00:00.000Z"), Date.parse("2026-10-21T00:00:00.000Z"));
    const run = { runId: String(Date.parse("2026-10-21T00:00:00.000Z")), status: "success", startedAt: "2026-10-21T00:00:00.000Z", automation: { id: "a1" }, job: "j1" };
    assert.ok(matchesRunFilter(run, {}));
    assert.ok(matchesRunFilter(run, { status: "success", automation: "a1", job: "j1" }));
    assert.ok(!matchesRunFilter(run, { status: "error" }));
    assert.ok(!matchesRunFilter(run, { automation: "a2" }));
    assert.ok(!matchesRunFilter(run, { job: "j2" }));
    assert.ok(matchesRunFilter(run, { since: "2026-10-20T00:00:00Z" }));
    assert.ok(!matchesRunFilter(run, { since: "2026-10-22T00:00:00Z" }));
    // A live row has no startedAt: the id is its moment.
    assert.ok(matchesRunFilter({ runId: "1761000000000", status: "running" }, { since: 1760999999999 }));
    assert.ok(!matchesRunFilter({ runId: "1761000000000", status: "running" }, { since: 1761000000001 }));
    assert.ok(matchesRunFilter({ runId: "abc", status: "running" }, { since: 1761000000001 }), "an id that is not a moment is not filtered out");
    // A durable resume restarts `startedAt`: the run is still when it was launched.
    const resumed = { runId: "1761000000000", status: "success", startedAt: "2026-11-01T00:00:00.000Z" };
    assert.equal(launchedAt(resumed), 1761000000000);
    assert.ok(!matchesRunFilter(resumed, { since: "2026-10-25T00:00:00Z" }));
    assert.equal(launchedAt({ runId: "abc", startedAt: "2026-11-01T00:00:00.000Z" }), Date.parse("2026-11-01T00:00:00.000Z"), "an id that is no moment: its startedAt");
    assert.ok(!matchesRunFilter({ runId: "abc", status: "success", startedAt: "2026-10-20T00:00:00.000Z" }, { since: "2026-10-25T00:00:00Z" }));
    assert.equal(launchedAt({ runId: "abc" }), undefined);
  });

  it("a page of run ids: `limit` after `before`, the default and the cap", () => {
    const ids = Array.from({ length: 700 }, (_, i) => String(1761000000000 + i)).reverse(); // newest first
    assert.deepEqual(runsPage(ids, {}), ids.slice(0, RUN_LIST_DEFAULT_LIMIT));
    assert.deepEqual(runsPage(ids, { limit: "3" }), ids.slice(0, 3));
    assert.deepEqual(runsPage(ids, { limit: 3, before: ids[2] }), ids.slice(3, 6));
    assert.equal(runsPage(ids, { limit: 10_000 }).length, RUN_LIST_MAX_LIMIT);
    for (const limit of ["0", "-4", "nope", ""]) assert.equal(runsPage(ids, { limit }).length, RUN_LIST_DEFAULT_LIMIT, `limit ${JSON.stringify(limit)}`);
    assert.deepEqual(runsPage(ids, { limit: 2, before: ids[ids.length - 1] }), [], "nothing after the oldest");
    // The cursor run was deleted: the page still starts at the next older one.
    const gone = ids[5];
    assert.deepEqual(runsPage(ids.filter((id) => id !== gone), { limit: 2, before: gone }), ids.slice(6, 8));
  });

  it("a trial's run is left out of a listing, but for `trials` and the asking sample's own; a filtered page reads on until it is full", async () => {
    const trial = { case: "case-1", claims: ["c-1"] };
    assert.equal(leftOutTrial({ trial }), true);
    assert.equal(leftOutTrial({ trial }, undefined, true), false, "asked for on purpose");
    assert.equal(leftOutTrial({ trial, job: "trial-a" }, { trial, trialJob: "trial-a" }), false, "the asking sample's own turn");
    assert.equal(leftOutTrial({ trial, job: "trial-b" }, { trial, trialJob: "trial-a" }), true, "another sample of the same case");
    assert.equal(leftOutTrial({ trial: { ...trial, case: "case-2" } }, { trial }), true);
    for (const work of [{}, { job: "j" }, null, undefined]) assert.equal(leftOutTrial(work), false);

    // A hidden task's names no claim: there for its own sample and a person, asked for or not.
    const hidden = { case: "case-3", claims: [] };
    assert.equal(hiddenFrom({ trial: hidden, job: "trial-c" }), true);
    assert.equal(leftOutTrial({ trial: hidden, job: "trial-c" }, undefined, true), true);
    assert.equal(hiddenFrom({ trial: hidden, job: "trial-c" }, { trial: hidden, trialJob: "trial-c" }), false);
    assert.equal(hiddenFrom({ trial: hidden, job: "trial-c" }, { trial: hidden, trialJob: "trial-d" }), true);
    assert.equal(leftOutTrial({ trial: hidden, job: "trial-c" }, { person: true }, true), false);
    for (const run of [{ trial }, {}, null, undefined]) assert.equal(hiddenFrom(run), false);

    // Newest first: every other run a trial's.
    const ids = Array.from({ length: 10 }, (_, i) => String(1761000000000 + i)).reverse();
    const isTrial = (id: string) => Number(id) % 2 === 0;
    const work = ids.filter((id) => !isTrial(id));
    const keep = async (id: string) => !isTrial(id);
    assert.deepEqual(await runsPageWhere(ids, { limit: 3 }, keep), work.slice(0, 3));
    assert.deepEqual(await runsPageWhere(ids, { limit: 3, before: work[2] }, keep), work.slice(3, 5), "short: no older run passes");
    assert.deepEqual(await runsPageWhere(ids, { limit: 3 }, keep, 4), work.slice(0, 2), "at most `scan` ids are tried");

    const store = new MemoryRunStore();
    for (const runId of ids) {
      await store.append("wf", runId, ev("run.start", "wf", { runId, ...(isTrial(runId) ? { trial } : {}) }));
      if (runId !== ids[0]) await store.finalize("wf", runId, { runId, workflow: "wf", startedAt: "2026-10-21T00:00:00.000Z", status: "success", input: {}, ...(isTrial(runId) ? { trial } : {}) });
    }
    assert.equal(isTrial(ids[0]!), false, "the newest, still going, is no trial's: read off its run.start");
    assert.deepEqual(await workRuns(store, "wf", ids, 3), work.slice(0, 3));
    assert.deepEqual(await workRuns(store, "wf", ids, 3, undefined, true), ids.slice(0, 3));
  });

  it("a list row is the summary without its payloads", () => {
    const row = listEntryOf({ runId: "1", workflow: "w", startedAt: "s", finishedAt: "f", durationMs: 1, status: "success", input: { a: 1 }, output: { b: 2 }, stepCounts: { x: 1 }, actor: "me", app: { name: "a", version: "v1" } });
    assert.deepEqual(row, { runId: "1", workflow: "w", startedAt: "s", finishedAt: "f", durationMs: 1, status: "success", actor: "me", app: { name: "a", version: "v1" } });
  });

  it("the event cap keeps the head and the last event, skips what the caller has, and slims long fields", () => {
    const events = [ev("run.start"), ...Array.from({ length: 10 }, (_, i) => ev("step.end", `wf/s${i}`, { output: { i } })), ev("run.end")];
    const capped = capEvents(events, 0, 5);
    assert.equal(capped.length, 5);
    assert.equal(capped[0]!.type, "run.start");
    assert.equal(capped.at(-1)!.type, "run.end", "the terminal event survives the cut");
    assert.equal(capped[3]!.path, "wf/s2");
    const skipped = capEvents(events, 11);
    assert.deepEqual(skipped.map((e) => e.type), ["run.end"]);
    assert.deepEqual(capEvents(events, 100), []);
    const long = capEvents([ev("step.end", "wf/s", { output: { text: "x".repeat(70_000) } })]);
    assert.equal((long[0]!.output as { text: string }).text, "[70000 chars not logged]");
    assert.equal(capEvents(events).length, events.length, "under the cap: whole");
    // The kit's useRunEvents pages past the cut by this number.
    assert.equal(KIT_RUN_EVENTS_MAX, RUN_EVENTS_MAX);
  });

  it("a file comes back as text or base64, typed by extension, cut at the cap", () => {
    assert.equal(mediaTypeOf("a/b/report.md"), "text/markdown");
    assert.equal(mediaTypeOf("shots/001.PNG"), "image/png");
    assert.equal(mediaTypeOf("noext"), "application/octet-stream");
    const text = fileResult("notes.txt", Buffer.from("hello"));
    assert.deepEqual(text, { path: "notes.txt", mediaType: "text/plain", bytes: 5, text: "hello" });
    const bin = fileResult("img.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    assert.equal(bin.base64, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]).toString("base64"));
    assert.equal(bin.text, undefined);
    const cut = fileResult("big.txt", Buffer.alloc(RUN_FILE_MAX_BYTES + 10, 0x61));
    assert.equal(cut.truncated, true);
    assert.equal(cut.text!.length, RUN_FILE_MAX_BYTES);
    assert.equal(cut.bytes, RUN_FILE_MAX_BYTES + 10);
  });

  it("a transcript comes back whole under the cap; over it, long strings are cut to head and tail, tighter until it fits", () => {
    const msgs = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "bash", input: { command: "cat big" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "bash", output: { type: "text", value: "a".repeat(50_000) + "TAIL" } }] },
      { role: "assistant", content: "done" },
    ];
    const whole = capTranscript(msgs, 1_000_000);
    assert.equal(whole.messages, msgs, "under the cap: the same messages");
    assert.equal(whole.truncated, undefined);

    const chars = JSON.stringify(msgs).length;
    const cut = capTranscript(msgs, 40_000);
    assert.deepEqual(cut.truncated, { chars, strings: 1, stringMax: 16_384 }, "64k did not fit, 16k does");
    assert.ok(JSON.stringify(cut.messages).length <= 40_000);
    const value = (cut.messages[3]!.content as any)[0].output.value as string;
    assert.ok(value.startsWith("a".repeat(8192)) && value.endsWith("TAIL"), "head and tail kept");
    assert.match(value, /…\[33620 chars cut\]…/);
    assert.equal(cut.messages[4]!.content, "done", "short strings untouched");
    assert.equal((msgs[3]!.content as any)[0].output.value.length, 50_004, "the input is not mutated");
  });

  it("when cut strings are not enough, the middle is left out: the system prompt and the task stay, the newest that fit, never a tool result without its call", () => {
    const msgs: Array<{ role: string; content: unknown }> = [{ role: "system", content: "sys" }, { role: "user", content: "the task" }];
    for (let i = 0; i < 40; i++) {
      msgs.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: `c${i}`, toolName: "bash", input: { command: `step ${i}` } }] });
      msgs.push({ role: "tool", content: [{ type: "tool-result", toolCallId: `c${i}`, toolName: "bash", output: { type: "text", value: "x".repeat(3_000) } }] });
    }
    msgs.push({ role: "assistant", content: "the answer" });
    const out = capTranscript(msgs, 30_000);
    assert.ok(JSON.stringify(out.messages).length <= 30_000);
    assert.deepEqual(out.messages.slice(0, 2), msgs.slice(0, 2), "the head stays");
    assert.equal(out.messages.at(-1)!.content, "the answer", "the newest stays");
    assert.equal(out.messages[2]!.role, "assistant", "the kept tail never starts on a tool result");
    const t = out.truncated!;
    assert.equal(t.stringMax, 4_096);
    assert.equal(t.strings, 0, "no string was over 4k");
    assert.equal(t.messages!.at, 2);
    assert.equal(out.messages.length, msgs.length - t.messages!.count);
    assert.ok(t.messages!.count > 0 && t.messages!.count % 2 === 0, "whole call + result pairs left out");
  });
});

describe("run/list — what one call reads of a big workflow", () => {
  it("stops at the first run launched before `since`, and a filter reads the newest RUN_LIST_SCAN_MAX runs, no further", async () => {
    const dir = join(tmpdir(), `strut-runs-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const workspace = new FileWorkspaceStore(dir);
    await workspace.publishWorkflowByContent("wf", ["name: wf", "steps:", "  - id: a", "    type: log", "    config:", "      message: hi"].join("\n"));
    const store = new MemoryRunStore();
    const strut = await createStrut({ workspace, store, dataDir: dir, registry: {} as StepRegistry, serveUi: false, enableChat: false, autoResume: false, scheduler: false });
    try {
      const runs = (strut.services as { runs: RunsCapability }).runs;
      const base = 1_761_000_000_000;
      const total = RUN_LIST_SCAN_MAX + 500;
      const ids: string[] = [];
      for (let i = 0; i < total; i++) {
        const runId = String(base + i * 1000);
        ids.push(runId);
        const at = new Date(base + i * 1000).toISOString();
        await store.append("wf", runId, { ts: at, runId, path: "wf", type: "run.start", input: {} });
        // The oldest run is the one error; the rest succeeded.
        await store.finalize("wf", runId, { runId, workflow: "wf", startedAt: at, finishedAt: at, durationMs: 1, status: i === 0 ? "error" : "success", input: {} });
      }
      ids.reverse(); // newest first
      let reads = 0;
      const getRunSummary = store.getRunSummary.bind(store);
      store.getRunSummary = async (wf, id) => (reads++, getRunSummary(wf, id));

      // `since`: the newest 100, and nothing older is read.
      const since = Number(ids[99]);
      const recent = await runs.list({ workflow: "wf", since, limit: RUN_LIST_MAX_LIMIT });
      assert.deepEqual(recent.map((r) => r.runId), ids.slice(0, 100));
      assert.equal(reads, 100);

      // A filter that matches only a run past the newest RUN_LIST_SCAN_MAX: not found, and no more read.
      reads = 0;
      assert.deepEqual(await runs.list({ workflow: "wf", status: "error" }), []);
      assert.equal(reads, RUN_LIST_SCAN_MAX);

      // Unfiltered, the limit is reached first.
      reads = 0;
      assert.equal((await runs.list({ workflow: "wf", limit: RUN_LIST_MAX_LIMIT })).length, RUN_LIST_MAX_LIMIT);
      assert.equal(reads, RUN_LIST_MAX_LIMIT);
    } finally {
      await strut.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("a trial's runs are no work done here", () => {
  it("a hidden task's run is not there for a job at any door to runs, whatever its step says; its own sample and a person read it", async () => {
    const dir = join(tmpdir(), `strut-runs-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const workspace = new FileWorkspaceStore(dir);
    await workspace.publishWorkflowByContent("wf", ["name: wf", "steps:", "  - id: a", "    type: log", "    config:", "      message: hi"].join("\n"));
    const store = new MemoryRunStore();
    const strut = await createStrut({ workspace, store, dataDir: dir, registry: {} as StepRegistry, serveUi: false, enableChat: false, autoResume: false, scheduler: false });
    try {
      const hidden = { case: "case-h", claims: [] };
      const job = "trial-t0123456789-00000001";
      const [open, secret] = ["1761000002000", "1761000001000"];
      for (const [runId, trial] of [[open, { case: "case-o", claims: ["c-1"] }], [secret, hidden]] as const) {
        const at = new Date(Number(runId)).toISOString();
        const marked = { trial, ...(runId === secret ? { job } : {}) };
        await store.append("wf", runId, { ts: at, runId, path: "wf", type: "run.start", input: { ask: `asked ${runId}` }, ...marked });
        await store.append("wf", runId, { ts: at, runId, path: "wf/a", type: "step.end", stepType: "log", output: "hi" });
        await store.finalize("wf", runId, { runId, workflow: "wf", startedAt: at, finishedAt: at, durationMs: 1, status: "success", input: { ask: `asked ${runId}` }, ...marked });
      }
      /** Every read of a run the bag has, as a step asks it: what each door shows of `runId`. */
      const look = defineStep({
        type: "look",
        input: z.object({ runId: z.string(), by: z.any().optional() }),
        output: z.any(),
        async run(cfg, ctx) {
          const { runs, authoring } = ctx!.services as { runs: RunsCapability; authoring: AuthoringCapability };
          const q = { workflow: "wf", runId: cfg.runId };
          const has = (v: unknown) => JSON.stringify(v ?? null).includes(`asked ${cfg.runId}`) || JSON.stringify(v ?? null).includes(`"runId":"${cfg.runId}"`);
          return {
            "run/get": has(await runs.get(q, cfg.by)),
            "run/events": has(await runs.events(q, cfg.by).catch(() => null)),
            "run/list": has(await runs.list({ workflow: "wf", trials: true }, cfg.by)),
            "meta/get-run": has(((v) => ((v as { error?: string }).error ? null : v))(await authoring.getRun("wf", cfg.runId, {}, cfg.by))),
            "meta/list-runs": has(await authoring.listRuns("wf", 50, cfg.by, true)),
            "meta/search-runs": has(((await authoring.searchRuns("wf", "hi", { runIds: [cfg.runId] }, cfg.by)) as { runsWithMatches: unknown }).runsWithMatches),
          };
        },
      });
      const flow = flowFromYaml("asks", "v1", 'name: asks\nsteps:\n  - id: look\n    type: look\n    config: { runId: "{{ input.runId }}", by: "{{ input.by }}" }\n');
      const services = { ...(strut.services as object), trials: { isEvalJob: () => true } };
      const doors = async (runId: string, opts: object, by?: object) => {
        const ran = await runWorkflow(flow, { runId, by }, { look } as unknown as StepRegistry, { services, ...opts });
        assert.equal(ran.status, "success", JSON.stringify(ran.error));
        return new Set(Object.values(ran.output as Record<string, boolean>));
      };
      const [shown, notThere] = [new Set([true]), new Set([false])];
      assert.deepEqual(await doors(secret, { job: "experiment-1" }), notThere);
      assert.deepEqual(await doors(secret, { job: "experiment-1" }, { trial: hidden, trialJob: job }), notThere, "said to be the sample's");
      assert.deepEqual(await doors(secret, { job: "experiment-1" }, { person: true }), notThere, "said to be a person's");
      assert.deepEqual(await doors(secret, {}), notThere, "nor for a run of no job");
      assert.deepEqual(await doors(secret, { job, trial: hidden }), shown, "its own sample's later turn");
      assert.deepEqual(await doors(open, { job: "experiment-1" }), shown, "an open task's is read as before");

      const get = async (path: string) => (await (await strut.app.request(`/workflows/wf/runs${path}`)).json()) as unknown;
      assert.deepEqual(((await get("?trials=1")) as Array<{ runId: string }>).map((r) => r.runId), [open, secret]);
      assert.deepEqual(((await get(`/${secret}`)) as { input: unknown }).input, { ask: `asked ${secret}` });
    } finally {
      await strut.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("every list of a workflow's runs leaves them out but for `trials`: GET /workflows/:name/runs, run/list, the builder's meta/list-runs and its search", async () => {
    const dir = join(tmpdir(), `strut-runs-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const workspace = new FileWorkspaceStore(dir);
    await workspace.publishWorkflowByContent("wf", ["name: wf", "steps:", "  - id: a", "    type: log", "    config:", "      message: hi"].join("\n"));
    const store = new MemoryRunStore();
    const strut = await createStrut({ workspace, store, dataDir: dir, registry: {} as StepRegistry, serveUi: false, enableChat: false, autoResume: false, scheduler: false });
    try {
      const trial = { case: "case-1", claims: ["c-1"] };
      // Newest first: two runs of work, then a trial's samples, then the oldest work.
      const base = 1_761_000_000_000;
      const ids = Array.from({ length: 8 }, (_, i) => String(base + (8 - i) * 1000));
      const trialIds = new Set(ids.slice(2, 7));
      for (const runId of ids) {
        const at = new Date(Number(runId)).toISOString();
        const marked = trialIds.has(runId) ? { trial, job: `trial-t0123456789-0000000${runId.slice(-4, -3)}` } : {};
        await store.append("wf", runId, { ts: at, runId, path: "wf", type: "run.start", input: {}, ...marked });
        await store.append("wf", runId, { ts: at, runId, path: "wf/a", type: "step.end", stepType: "log", output: "hi" });
        await store.finalize("wf", runId, { runId, workflow: "wf", startedAt: at, finishedAt: at, durationMs: 1, status: "success", input: {}, ...marked });
      }
      const work = ids.filter((id) => !trialIds.has(id));

      const page = async (q: string) => ((await (await strut.app.request(`/workflows/wf/runs?${q}`)).json()) as Array<{ runId: string; trial?: unknown }>).map((r) => r.runId);
      assert.deepEqual(await page("limit=2"), work.slice(0, 2));
      // The next page reads past the trial's five to fill itself.
      assert.deepEqual(await page(`limit=2&before=${work[1]}`), work.slice(2));
      assert.deepEqual(await page("limit=50"), work, "fewer than `limit`: there is no older run of work");
      assert.deepEqual(await page("limit=50&trials=1"), ids, "an admin asks for them");

      const runs = (strut.services as { runs: RunsCapability }).runs;
      assert.deepEqual((await runs.list({ workflow: "wf" })).map((r) => r.runId), work);
      assert.deepEqual((await runs.list({ workflow: "wf", trials: true })).map((r) => r.runId), ids);
      // The asking sample's own turn is its to read back; another's is not.
      const sample = [...trialIds][0]!;
      const job = (await store.getRunSummary("wf", sample))!.job!;
      assert.deepEqual((await runs.list({ workflow: "wf" }, { trial, trialJob: job })).map((r) => r.runId).sort(), [...work, sample].sort());

      const authoring = (strut.services as { authoring: AuthoringCapability }).authoring;
      const listed = (await authoring.listRuns("wf", 50)) as { runs: Array<{ runId: string }> };
      assert.deepEqual(listed.runs.map((r) => r.runId), work);
      assert.equal(((await authoring.listRuns("wf", 50, undefined, true)) as { runs: unknown[] }).runs.length, ids.length);
      const found = (await authoring.searchRuns("wf", "hi", { runLimit: 50 })) as { runsWithMatches: Array<{ runId: string }> };
      assert.deepEqual(found.runsWithMatches.map((r) => r.runId), work);
      const named = (await authoring.searchRuns("wf", "hi", { runIds: [sample] })) as { runsWithMatches: Array<{ runId: string }> };
      assert.deepEqual(named.runsWithMatches.map((r) => r.runId), [sample], "a run named is searched whatever it is");

      // A run a trial's turn launches is a trial's too, answering no turn of its own.
      const { runId: launched } = await runs.launch({ workflow: "wf", input: {} }, { trial: { ...trial, after: sample }, trialJob: job });
      for (let i = 0; i < 100 && !(await store.getRunSummary("wf", launched)); i++) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual((await store.getRunSummary("wf", launched))?.trial, trial);
      assert.equal((await page("limit=50")).includes(launched), false);

      // GET /jobs: a trial's own job is listed with `?trials=1` alone.
      const jobs = (strut.services as { jobs: { recordRun(job: string, run: { workflow: string; runId: string }): Promise<void> } }).jobs;
      await jobs.recordRun("j-real", { workflow: "wf", runId: work[0]! });
      await jobs.recordRun(job, { workflow: "wf", runId: sample });
      const listed2 = async (q: string) => ((await (await strut.app.request(`/jobs${q}`)).json()) as { jobs: Array<{ job: string }> }).jobs.map((j) => j.job);
      assert.deepEqual(await listed2(""), ["j-real"]);
      assert.deepEqual((await listed2("?trials=1")).sort(), ["j-real", job].sort());
    } finally {
      await strut.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
