import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createTasks, memoryTaskStores, openTaskStores, tasksPath, TaskError, type TasksService, type WorkerTask } from "./tasks.js";
import { RunController } from "../run-control.js";
import { createStrut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import type { RunSummary, StepRegistry } from "../core.js";
import human from "../steps/core/human.js";
import loop from "../steps/core/loop.js";
import pack from "../steps/core/pack.js";
import leases from "../steps/lib/task/leases.js";

/**
 * A run's read of its own task's leases (`task/leases`, `runLeases`): who
 * holds it now and who held it, by the task or by the human step that made
 * it, and a read that waits for the next hand-over. One suite over the
 * SQLite files and the memory twins, then a workflow whose branch watches
 * its human step's task while that step waits.
 */

const NONE = { type: "object", properties: {} };
const code = (c: string, re?: RegExp) => (e: unknown) => e instanceof TaskError && e.code === c && (!re || re.test(e.message));

for (const impl of ["SQLite", "memory"] as const) {
  describe(`a run's leases: ${impl}`, () => {
    let dir: string;
    let clock = Date.parse("2026-12-05T12:00:00Z");
    let svc: TasksService;
    const tasks = () => svc.capability;
    const here = new RunController("r1", "rescue").forUnit();

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-run-leases-"));
      svc = createTasks({
        ...(impl === "SQLite" ? { open: () => openTaskStores({ dataDir: dir }), exists: () => existsSync(tasksPath(dir)) } : { open: async () => memoryTaskStores() }),
        now: () => clock,
        principal: "client",
      });
      await tasks().setType("drive", { app: "teleop", answer: NONE }, "staff");
      for (const w of ["ann", "bob"]) await tasks().grant(w, "drive", "staff");
    });
    afterEach(async () => {
      await svc.close();
      await rm(dir, { recursive: true, force: true });
    });

    const ask = () => tasks().ensure({ type: "drive", workflow: "rescue", runId: "r1", path: "rescue/ask" });
    const read = (input: Parameters<NonNullable<ReturnType<typeof tasks>["runLeases"]>>[0], control = here) => tasks().runLeases!(input, { control });

    it("by the human step: none before the task is made, then each worker's hold, oldest first, with no lease id", async () => {
      assert.deepEqual(await read({ step: "ask" }), { task: null, holders: [], leases: [], cursor: "none" });
      const { task } = await ask();
      const a = (await tasks().next("ann", { type: "drive" })) as WorkerTask;
      const took = clock;
      clock += 90_000;
      await tasks().skip("ann", { lease: a.lease, reason: "wheel jammed on the hose, over to you" });
      await tasks().next("bob", { type: "drive" });
      const out = await read({ step: "ask" });
      assert.equal(out.task, task.id);
      assert.equal(out.status, "open");
      assert.deepEqual(out.holders, ["bob"]);
      assert.deepEqual(
        out.leases.map((l) => [l.worker, l.status, l.reason]),
        [
          ["ann", "skipped", "wheel jammed on the hose, over to you"],
          ["bob", "open", undefined],
        ],
      );
      assert.equal(out.leases[0]!.taken, took);
      assert.equal(out.leases[0]!.closed, clock);
      assert.equal(out.leases[1]!.closed, undefined);
      assert.ok(!JSON.stringify(out).includes(a.lease), "a lease's id is the worker's, never the run's");
      assert.deepEqual(await read({ task: task.id }), out, "by its id the same");
    });

    it("a lease past its time reads as run out before the sweep marks it, and an answer settles the task", async () => {
      const { task } = await ask();
      const b = (await tasks().next("bob", { type: "drive" })) as WorkerTask;
      const before = await read({ task: task.id });
      clock = b.expires + 1;
      const out = await read({ task: task.id });
      assert.deepEqual(out.holders, []);
      assert.deepEqual([out.leases[0]!.status, out.leases[0]!.closed], ["expired", b.expires]);
      assert.notEqual(out.cursor, before.cursor, "running out is a change");
      const a = (await tasks().next("ann", { type: "drive" })) as WorkerTask;
      await tasks().submit("ann", { lease: a.lease, answer: {} });
      const done = await read({ task: task.id });
      assert.equal(done.status, "settled");
      assert.deepEqual(done.leases.map((l) => [l.worker, l.status]), [["bob", "expired"], ["ann", "submitted"]]);
    });

    it("with since and wait, holds until a worker takes or lets go, and no longer than wait", async () => {
      const { task } = await ask();
      const first = await read({ task: task.id });
      const t0 = Date.now();
      const still = await read({ task: task.id, since: first.cursor, wait: 300 });
      assert.ok(Date.now() - t0 >= 250, "held while nothing changed");
      assert.equal(still.cursor, first.cursor);
      const held = read({ task: task.id, since: first.cursor, wait: 5000 });
      setTimeout(() => void tasks().next("ann", { type: "drive" }), 100);
      const t1 = Date.now();
      const taken = await held;
      assert.ok(Date.now() - t1 < 2000, "back on the take, not at the end of wait");
      assert.deepEqual(taken.holders, ["ann"]);
      assert.deepEqual(await read({ task: task.id, since: "another" }), taken, "a cursor that differs answers at once");
    });

    it("refuses another run's task, a call with no run, and a call naming both or neither", async () => {
      const { task } = await ask();
      await assert.rejects(read({ task: task.id }, new RunController("r2", "rescue").forUnit()), code("unknown_task"));
      await assert.rejects(tasks().runLeases!({ task: task.id }, {}), code("unknown_task"), "no run at all: an app page's call");
      await assert.rejects(read({ task: "t-nope" }), code("unknown_task"));
      await assert.rejects(read({ task: task.id, step: "ask" }), code("bad_request", /one of task or step/));
      await assert.rejects(read({}), code("bad_request", /one of task or step/));
      await assert.rejects(read({ task: task.id, wait: -1 }), code("bad_request", /wait/));
    });
  });
}

describe("task/leases in a workflow", () => {
  it("a branch beside the human step reads each hand-over while it waits, and the run goes on with the answer", async () => {
    const dir = join(tmpdir(), `strut-run-leases-wf-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const workspace = new WorkspaceManager(dir);
    const registry = { human, loop, pack, "task/leases": leases } as StepRegistry;
    const strut = await createStrut({ workspace, registry, serveUi: false, enableChat: false, scheduler: false, autoResume: false, wakeDelayMs: 0 });
    try {
      const t = strut.tasks.capability;
      await t.setType("drive", { app: "teleop", answer: NONE });
      for (const w of ["ann", "bob"]) await t.grant(w, "drive");
      await workspace.publishWorkflow("rescue", "v1", {
        steps: [
          { id: "ask", type: "human", config: { task: "drive" } },
          {
            id: "watch",
            depends: [],
            type: "loop",
            config: {
              maxIterations: 50,
              until: "{{ $current.status && $current.status !== 'open' }}",
              body: { id: "leases", type: "task/leases", config: { step: "ask", since: "{{ $current?.cursor }}", wait: 2000 } },
            },
          },
          { id: "done", depends: ["ask", "watch"], type: "pack", config: { by: "{{ ask.by }}", seen: "{{ watch.leases }}" } },
        ],
      });
      const res = await strut.app.request("/workflows/rescue/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {} }) });
      assert.equal(res.status, 202, await res.clone().text());
      const { runId } = (await res.json()) as { runId: string };

      const until = async <T>(f: () => Promise<T | undefined>, ms = 8000): Promise<T> => {
        const deadline = Date.now() + ms;
        for (;;) {
          const v = await f();
          if (v !== undefined) return v;
          if (Date.now() > deadline) throw new Error("timed out");
          await new Promise((r) => setTimeout(r, 20));
        }
      };
      const a = await until(async () => {
        const got = await t.next("ann", { type: "drive" });
        return "none" in got ? undefined : got;
      });
      await t.skip("ann", { lease: a.lease, reason: "over to you" });
      const b = await until(async () => {
        const got = await t.next("bob", { type: "drive" });
        return "none" in got ? undefined : got;
      });
      await t.submit("bob", { lease: b.lease, answer: {} });

      const s = await until(async () => {
        const x: RunSummary | null = await strut.store.getRunSummary("rescue", runId);
        return x && x.status !== "waiting" && x.status !== "running" ? x : undefined;
      });
      assert.equal(s.status, "success", JSON.stringify(s.error));
      const out = s.output as { by: string; seen: Array<{ worker: string; status: string; reason?: string }> };
      assert.equal(out.by, "bob");
      assert.deepEqual(out.seen.map((l) => [l.worker, l.status, l.reason]), [["ann", "skipped", "over to you"], ["bob", "submitted", undefined]]);
      const turns = (await strut.store.getRunEvents("rescue", runId)).filter((e) => e.type === "step.end" && e.path?.includes("/leases"));
      assert.ok(turns.length <= 6, `one turn per change, not one a poll (${turns.length})`);
    } finally {
      await strut.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
