import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile, appendFile, readFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { z } from "zod";

import { flow, step, defineStep, type StepRegistry, type RunEvent } from "./core.js";
import { runWorkflow, settleUnfinishedRun } from "./runner.js";
import { MemoryRunStore, FileRunStore, type RunStore } from "./store.js";
import runCancelStep from "./steps/lib/run/cancel.js";
import { createStrut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { pathlessWorkspace } from "./test-util/pathless-workspace.js";
import { RunController, CancelledError, isCancelledError } from "./run-control.js";
import { buildJournal, changedSteps, invalidateFrom, invalidateSteps, readRunStart, transitiveDependents } from "./journal.js";
import type { SessionsCapability } from "./session-store.js";

// ── Test helpers ───────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A step that parks until released from the test, recording starts. */
function createGateStep() {
  const gates = new Map<string, { promise: Promise<void>; resolve: () => void }>();
  const started: string[] = [];
  const entry = (name: string) => {
    let e = gates.get(name);
    if (!e) {
      const d = deferred();
      e = { promise: d.promise, resolve: () => d.resolve() };
      gates.set(name, e);
    }
    return e;
  };
  const stepDef = defineStep({
    type: "gate",
    input: z.object({ name: z.string() }),
    output: z.any(),
    async run(cfg) {
      started.push(cfg.name);
      await entry(cfg.name).promise;
      return cfg.name;
    },
  });
  return {
    stepDef,
    started,
    release: (name: string) => entry(name).resolve(),
    waitForStart: (name: string) => waitFor(() => started.includes(name)),
  };
}

const valueStep = defineStep({
  type: "value",
  input: z.object({ result: z.any() }),
  output: z.any(),
  async run(cfg) {
    return cfg.result;
  },
});

function createCounterStep() {
  let count = 0;
  const stepDef = defineStep({
    type: "counter",
    input: z.any(),
    output: z.number(),
    async run() {
      count++;
      return count;
    },
  });
  return { stepDef, calls: () => count };
}

/** Fails the first `failCount` invocations, then succeeds. */
function createFlakeyStep(failCount: number) {
  let attempts = 0;
  const stepDef = defineStep({
    type: "flakey",
    input: z.any(),
    output: z.any(),
    async run() {
      attempts++;
      if (attempts <= failCount) throw new Error(`Attempt ${attempts} failed`);
      return { attempts };
    },
  });
  return { stepDef, attempts: () => attempts };
}

function reg(extra: Record<string, unknown>): StepRegistry {
  return { value: valueStep, ...extra } as StepRegistry;
}

function types(store: MemoryRunStore, wf: string, runId: string): string[] {
  return store.getEvents(wf, runId).map((e) => e.type);
}

// ── RunController unit tests ───────────────────────────────────────────────

describe("RunController", () => {
  it("checkpoint resolves immediately while running", async () => {
    const c = new RunController("r1", "wf");
    await c.checkpoint(); // must not hang
    assert.equal(c.state, "running");
  });

  it("cancel makes checkpoint throw CancelledError, idempotently", async () => {
    const c = new RunController("r1", "wf");
    c.cancel();
    c.cancel();
    await assert.rejects(() => c.checkpoint(), (e: unknown) => isCancelledError(e));
    assert.equal(c.state, "cancelling");
  });

  it("pause parks checkpoint; resume releases it", async () => {
    const c = new RunController("r1", "wf");
    c.pause();
    let passed = false;
    const p = c.checkpoint().then(() => (passed = true));
    await sleep(20);
    assert.equal(passed, false);
    c.resume();
    await p;
    assert.equal(passed, true);
  });

  it("cancel releases a PARKED checkpoint with CancelledError", async () => {
    const c = new RunController("r1", "wf");
    c.pause();
    const p = c.checkpoint();
    await sleep(10);
    c.cancel();
    await assert.rejects(() => p, (e: unknown) => isCancelledError(e));
  });

  it("effective state inherits the strictest ancestor (subtree control)", async () => {
    const parent = new RunController("p", "wf");
    const child = new RunController("c", "gen", parent);
    const grandchild = new RunController("g", "cand", child);

    parent.pause();
    assert.equal(grandchild.state, "paused"); // nothing busy → quiesced
    let passed = false;
    const p = grandchild.checkpoint().then(() => (passed = true));
    await sleep(10);
    assert.equal(passed, false);

    parent.cancel(); // strictest wins; also wakes the parked waiter
    await assert.rejects(() => p, (e: unknown) => isCancelledError(e));
    assert.equal(child.state, "cancelling");
  });

  it("pausing a child does not pause the parent or a sibling", async () => {
    const parent = new RunController("p", "wf");
    const a = new RunController("a", "genA", parent);
    const b = new RunController("b", "genB", parent);
    a.pause();
    assert.equal(a.state, "paused");
    assert.equal(parent.state, "running");
    await b.checkpoint(); // sibling unaffected
  });

  it("quiesced reflects busy units, including released parked units (forUnit)", async () => {
    const c = new RunController("r1", "wf");
    assert.equal(c.quiesced(), true);
    c.beginUnit();
    c.pause();
    assert.equal(c.quiesced(), false); // a unit is mid-flight
    assert.equal(c.state, "pausing"); // not yet parked

    // A unit-scoped checkpoint releases the unit while parked → quiesced.
    const unit = c.forUnit();
    const p = unit.checkpoint();
    await sleep(10);
    assert.equal(c.quiesced(), true);
    assert.equal(c.state, "paused");

    c.resume();
    await p;
    assert.equal(c.quiesced(), false); // unit re-acquired
    c.endUnit();
    assert.equal(c.quiesced(), true);
  });

  it("quiesced requires every descendant to be parked", () => {
    const parent = new RunController("p", "wf");
    const child = new RunController("c", "gen", parent);
    child.beginUnit();
    parent.pause();
    assert.equal(parent.quiesced(), false);
    child.endUnit();
    assert.equal(parent.quiesced(), true);
  });

  it("detach unlinks a completed child from the parent's quiescence", () => {
    const parent = new RunController("p", "wf");
    const child = new RunController("c", "gen", parent);
    child.beginUnit();
    parent.pause();
    assert.equal(parent.quiesced(), false);
    child.detach();
    assert.equal(parent.quiesced(), true);
  });

  it("resume does not clear cancelling", async () => {
    const c = new RunController("r1", "wf");
    c.cancel();
    c.resume();
    await assert.rejects(() => c.checkpoint(), (e: unknown) => isCancelledError(e));
  });
});

// ── Rung 1: cancel ─────────────────────────────────────────────────────────

describe("cancel", () => {
  it("cancels a run at the next DAG boundary; in-flight unit completes and is journaled", async () => {
    const gate = createGateStep();
    const store = new MemoryRunStore();
    const controller = new RunController("r1", "wf");
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step("a", "gate", { name: "a" }),
        step("b", "value", { result: "never" }),
      ],
    });

    const run = runWorkflow(wf, {}, reg({ gate: gate.stepDef }), {
      runId: "r1",
      store,
      controller,
    });

    await gate.waitForStart("a");
    controller.cancel();
    gate.release("a"); // the in-flight unit completes...

    const result = await run;
    assert.equal(result.status, "cancelled");

    const evts = types(store, "wf", "r1");
    assert.ok(evts.includes("step.end")); // ...and its output was journaled
    assert.ok(evts.includes("run.cancelled"));
    assert.ok(!evts.includes("run.error"));
    // b never started
    const bEvents = store.getEvents("wf", "r1").filter((e) => e.path === "wf/b");
    assert.equal(bEvents.length, 0);

    const summary = store.getSummary("wf", "r1");
    assert.equal(summary?.status, "cancelled");
    assert.equal(summary?.error, undefined);
  });

  it("force-cancel finalizes a run whose step never returns", async () => {
    const hang = defineStep({
      type: "hang",
      input: z.any(),
      output: z.any(),
      run: () => new Promise(() => {}), // never settles
    });
    const store = new MemoryRunStore();
    const controller = new RunController("r1", "wf");
    const wf = flow("wf", { input: z.any(), steps: [step("a", "hang", {})] });
    let settled = false;
    const run = runWorkflow(wf, {}, reg({ hang }), { runId: "r1", store, controller }).then((r) => {
      settled = true;
      return r;
    });
    await sleep(20);
    controller.cancel(); // cooperative: the stuck step holds the run
    await sleep(30);
    assert.equal(settled, false);
    controller.force();
    const result = await run;
    assert.equal(result.status, "cancelled");
    assert.equal(store.getSummary("wf", "r1")?.status, "cancelled");
    assert.ok(types(store, "wf", "r1").includes("run.cancelled"));
  });

  it("force on a parent abandons a stuck step in a child controller's run", async () => {
    const parent = new RunController("p", "wf");
    const child = new RunController("c", "wf", parent);
    const work = child.raceForce(new Promise(() => {}));
    parent.force();
    await assert.rejects(work, (e) => isCancelledError(e));
    await assert.rejects(child.raceForce(new Promise(() => {})), (e) => isCancelledError(e));
  });

  it("fires the onRunEnd teardown hook on cancellation", async () => {
    const gate = createGateStep();
    const controller = new RunController("r1", "wf");
    const disposed: string[] = [];
    const wf = flow("wf", {
      input: z.any(),
      steps: [step("a", "gate", { name: "a" })],
    });
    const run = runWorkflow(wf, {}, reg({ gate: gate.stepDef }), {
      runId: "r1",
      controller,
      services: { onRunEnd: async (id: string) => void disposed.push(id) },
    });
    await gate.waitForStart("a");
    controller.cancel();
    gate.release("a");
    await run;
    assert.deepEqual(disposed, ["r1"]);
  });

  it("stops a foreach between iterations", async () => {
    const gate = createGateStep();
    const store = new MemoryRunStore();
    const controller = new RunController("r1", "wf");
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step("each", "foreach", {
          items: ["x", "y", "z"],
          body: step("body", "gate", { name: "{{ $current }}" }),
        }),
      ],
    });

    const run = runWorkflow(wf, {}, reg({ gate: gate.stepDef }), {
      runId: "r1",
      store,
      controller,
    });

    await gate.waitForStart("x");
    controller.cancel();
    gate.release("x");

    const result = await run;
    assert.equal(result.status, "cancelled");
    assert.deepEqual(gate.started, ["x"]); // y, z never started
    // iteration 0 completed and journaled
    const iter0 = store.getEvents("wf", "r1").find(
      (e) => e.type === "step.end" && e.path === "wf/each#0",
    );
    assert.ok(iter0);
  });

  it("stops retrying at the retry boundary and skips onError (cancel is not the error path)", async () => {
    const flakey = createFlakeyStep(99);
    const fallbackRan = { value: false };
    const fallbackStep = defineStep({
      type: "fallback",
      input: z.any(),
      output: z.any(),
      async run() {
        fallbackRan.value = true;
        return "fallback";
      },
    });
    const store = new MemoryRunStore();
    const controller = new RunController("r1", "wf");
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step(
          "shaky",
          "flakey",
          {},
          {
            retry: { max: 5, delayMs: 30 },
            onError: step("rescue", "fallback", {}),
          },
        ),
      ],
    });

    const run = runWorkflow(wf, {}, reg({ flakey: flakey.stepDef, fallback: fallbackStep }), {
      runId: "r1",
      store,
      controller,
    });

    await waitFor(() => flakey.attempts() >= 1);
    controller.cancel();

    const result = await run;
    assert.equal(result.status, "cancelled");
    assert.equal(flakey.attempts(), 1); // no retry after cancel
    assert.equal(fallbackRan.value, false); // onError never diverted
  });

  it("cancelling a parent controller cancels a nested run attached to it", async () => {
    const gate = createGateStep();
    const parent = new RunController("parent", "outer");
    const child = new RunController("child", "inner", parent);
    const wf = flow("inner", {
      input: z.any(),
      steps: [
        step("a", "gate", { name: "a" }),
        step("b", "value", { result: "never" }),
      ],
    });
    const run = runWorkflow(wf, {}, reg({ gate: gate.stepDef }), {
      runId: "child",
      controller: child,
    });
    await gate.waitForStart("a");
    parent.cancel();
    gate.release("a");
    const result = await run;
    assert.equal(result.status, "cancelled");
  });
});

// ── Rung 2: pause / resume (in-memory) ─────────────────────────────────────

describe("pause/resume", () => {
  it("parks between DAG steps, quiesces, and resumes to completion", async () => {
    const gate = createGateStep();
    const store = new MemoryRunStore();
    const controller = new RunController("r1", "wf");
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step("a", "gate", { name: "a" }),
        step("b", "value", { result: "done" }),
      ],
    });

    const run = runWorkflow(wf, {}, reg({ gate: gate.stepDef }), {
      runId: "r1",
      store,
      controller,
    });

    await gate.waitForStart("a");
    controller.pause();
    assert.equal(controller.quiesced(), false); // a is mid-unit
    gate.release("a");

    await waitFor(() => controller.quiesced());
    assert.equal(controller.state, "paused");
    // a completed, b has not started
    const evts = store.getEvents("wf", "r1");
    assert.ok(evts.some((e) => e.type === "step.end" && e.path === "wf/a"));
    assert.ok(!evts.some((e) => e.path === "wf/b"));

    controller.resume();
    const result = await run;
    assert.equal(result.status, "success");
    assert.equal(result.output, "done");
  });

  it("a step's ctx.control checkpoint parks mid-step and counts as quiesced", async () => {
    const iterations: number[] = [];
    const loopy = defineStep({
      type: "loopy",
      input: z.any(),
      output: z.any(),
      async run(_cfg, ctx) {
        for (let i = 0; i < 4; i++) {
          await ctx.control?.checkpoint();
          iterations.push(i);
        }
        return iterations.length;
      },
    });
    const controller = new RunController("r1", "wf");
    const wf = flow("wf", {
      input: z.any(),
      steps: [step("l", "loopy", {})],
    });

    const run = runWorkflow(wf, {}, reg({ loopy }), { runId: "r1", controller });
    await waitFor(() => iterations.length >= 1);
    controller.pause();
    await waitFor(() => controller.quiesced()); // parked INSIDE the step
    const parkedAt = iterations.length;
    await sleep(30);
    assert.equal(iterations.length, parkedAt); // truly parked

    controller.resume();
    const result = await run;
    assert.equal(result.status, "success");
    assert.equal(iterations.length, 4);
  });

  it("pause between loop iterations", async () => {
    const gate = createGateStep();
    const store = new MemoryRunStore();
    const controller = new RunController("r1", "wf");
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step("l", "loop", {
          maxIterations: 5,
          until: "{{ $current === 'g1' }}",
          body: step("body", "gate", { name: "g{{ 1 + 0 }}" }),
        }),
      ],
    });
    // Only one iteration needed: until matches after the first.
    const run = runWorkflow(wf, {}, reg({ gate: gate.stepDef }), {
      runId: "r1",
      store,
      controller,
    });
    await gate.waitForStart("g1");
    controller.pause();
    gate.release("g1");
    await waitFor(() => controller.quiesced());
    controller.resume();
    const result = await run;
    assert.equal(result.status, "success");
  });
});

// ── Rung 3: durable resume (journal replay) ────────────────────────────────

describe("journal", () => {
  it("buildJournal maps step.end paths to outputs, last write wins", () => {
    const events = [
      { type: "step.end", path: "wf/a", output: 1 },
      { type: "step.end", path: "wf/b", output: "old" },
      { type: "step.end", path: "wf/b", output: "new" },
      { type: "step.start", path: "wf/c", input: 0 },
    ] as RunEvent[];
    const j = buildJournal(events);
    assert.deepEqual(j, { "wf/a": 1, "wf/b": "new" });
  });

  it("readRunStart recovers input, hash, and params", () => {
    const events = [
      {
        type: "run.start",
        path: "wf",
        input: { x: 1 },
        workflowHash: "abc",
        params: { knob: 2 },
        continues: "hive-1",
      },
    ] as RunEvent[];
    const rs = readRunStart(events);
    assert.deepEqual(rs?.input, { x: 1 });
    assert.equal(rs?.workflowHash, "abc");
    assert.deepEqual(rs?.params, { knob: 2 });
    assert.equal(rs?.continues, "hive-1", "a resume opens the conversation it continues again");
  });

  it("readRunStart reads the version a durable resume moved the run onto", () => {
    const events = [
      { type: "run.start", path: "wf", input: {}, workflowHash: "v1" },
      { type: "run.resumed", path: "wf", live: true },
      { type: "run.resumed", path: "wf", workflowHash: "v2" },
    ] as RunEvent[];
    assert.equal(readRunStart(events)?.workflowHash, "v2");
    assert.equal(readRunStart(events.slice(0, 2))?.workflowHash, "v1", "an unpause moves nothing");
  });

  it("changedSteps names what a new version changed: config, deps (implicit ones too), params read, new steps", () => {
    const prev = flow("wf", {
      input: z.any(),
      params: { prompt: "old", size: 3 },
      steps: [
        step("a", "value", { result: 1 }),
        step("b", "value", { result: "{{ params.prompt }}" }),
        step("c", "value", { result: "{{ params.size }}" }, { depends: [] }),
        step("d", "value", { result: 4 }, { depends: ["a"] }),
      ],
    });
    assert.deepEqual(changedSteps(prev, prev), []);
    const next = flow("wf", {
      input: z.any(),
      params: { prompt: "new", size: 3 },
      steps: [
        step("a", "value", { result: 1 }),
        step("d", "value", { result: 4 }, { depends: ["a"] }), // moved, same deps
        step("b", "value", { result: "{{ params.prompt }}" }), // reads a changed param; now after d
        step("c", "value", { result: "{{ params.size }}" }, { depends: [] }),
        step("e", "value", { result: 5 }, { depends: [] }),
      ],
    });
    assert.deepEqual(changedSteps(prev, next), ["b", "e"]);
    const retried = flow("wf", { input: z.any(), params: prev.params!, steps: prev.steps.map((s) => (s.id === "c" ? { ...s, options: { retry: { max: 2 } } } : s)) });
    assert.deepEqual(changedSteps(prev, retried), ["c"]);
    const settled = { ...prev, settings: { privacy: "strict" } };
    assert.deepEqual(changedSteps(prev, settled), ["a", "b", "c", "d"], "a settings change reaches every step");
  });

  it("invalidateSteps drops the changed steps and everything downstream, iterations included", () => {
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step("a", "value", { result: 1 }),
        step("b", "value", { result: 2 }),
        step("c", "value", { result: 3 }),
        step("side", "value", { result: 4 }, { depends: [] }),
      ],
    });
    const journal = { "wf/a": 1, "wf/b": 2, "wf/b#0": 2, "wf/c": 3, "wf/c/inner": 3, "wf/side": 4 };
    const inv = invalidateSteps(journal, ["b"], wf);
    assert.deepEqual(Object.keys(inv.journal).sort(), ["wf/a", "wf/side"]);
    assert.deepEqual(inv.dropped, ["wf/b", "wf/b#0", "wf/c", "wf/c/inner"]);
  });

  it("transitiveDependents follows explicit and implicit deps", () => {
    const steps = [
      step("a", "value", { result: 1 }),
      step("b", "value", { result: 2 }), // implicit: depends a
      step("c", "value", { result: 3 }, { depends: ["a"] }),
      step("d", "value", { result: 4 }, { depends: ["c"] }),
    ];
    assert.deepEqual([...transitiveDependents(steps, "a")].sort(), ["b", "c", "d"]);
    assert.deepEqual([...transitiveDependents(steps, "c")].sort(), ["d"]);
  });

  it("invalidateFrom drops the target, its dependents, and container entries — keeping foreach siblings", async () => {
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step("prep", "value", { result: 1 }),
        step("each", "foreach", {
          items: [1, 2, 3],
          body: step("body", "value", { result: "{{ $current }}" }),
        }),
        step("after", "value", { result: "{{ each }}" }),
      ],
    });
    const journal = {
      "wf/prep": 1,
      "wf/each": [1, 2, 3],
      "wf/each#0": 1,
      "wf/each#1": 2,
      "wf/each#2": 3,
      "wf/after": "x",
    };
    const inv = await invalidateFrom(journal, "wf/each#1", wf);
    assert.deepEqual(Object.keys(inv.journal).sort(), ["wf/each#0", "wf/each#2", "wf/prep"]);
    assert.deepEqual(inv.dropped.sort(), ["wf/after", "wf/each", "wf/each#1"]);
  });

  it("invalidateFrom drops LATER iterations of a loop (sequential), keeping earlier ones", async () => {
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step("l", "loop", {
          maxIterations: 5,
          until: "{{ $current === 3 }}",
          body: step("body", "value", { result: 1 }),
        }),
      ],
    });
    const journal = {
      "wf/l": 3,
      "wf/l#0": 1,
      "wf/l#1": 2,
      "wf/l#2": 3,
    };
    const inv = await invalidateFrom(journal, "wf/l#1", wf);
    assert.deepEqual(Object.keys(inv.journal), ["wf/l#0"]);
  });

  it("invalidateFrom on a plain top-level step drops it plus downstream only", async () => {
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step("a", "value", { result: 1 }),
        step("b", "value", { result: 2 }),
        step("c", "value", { result: 3 }),
      ],
    });
    const journal = { "wf/a": 1, "wf/b": 2, "wf/c": 3 };
    const inv = await invalidateFrom(journal, "wf/b", wf);
    assert.deepEqual(Object.keys(inv.journal), ["wf/a"]);
    assert.deepEqual(inv.dropped.sort(), ["wf/b", "wf/c"]);
  });
});

describe("durable resume", () => {
  it("replays completed steps and re-executes from the first incomplete one", async () => {
    const counter = createCounterStep();
    const flakey = createFlakeyStep(1);
    const store = new MemoryRunStore();
    const wf = flow("wf", {
      input: z.object({ x: z.number() }),
      steps: [
        step("one", "counter", {}),
        step("two", "flakey", {}),
        step("three", "value", { result: "{{ two.attempts }}" }),
      ],
    });
    const registry = reg({ counter: counter.stepDef, flakey: flakey.stepDef });

    // First run: `two` fails → status error. `one` completed and journaled.
    const first = await runWorkflow(wf, { x: 1 }, registry, { runId: "r1", store });
    assert.equal(first.status, "error");
    assert.equal(counter.calls(), 1);

    // Resume: replay the journal, re-execute the failed step + downstream.
    const journal = buildJournal(store.getEvents("wf", "r1"));
    assert.ok("wf/one" in journal);
    const second = await runWorkflow(wf, { x: 1 }, registry, {
      runId: "r1",
      store,
      journal,
      resume: true,
    });
    assert.equal(second.status, "success");
    assert.equal(second.output, 2); // flakey succeeded on its 2nd attempt
    assert.equal(counter.calls(), 1); // `one` was REPLAYED, not re-executed

    const evts = store.getEvents("wf", "r1");
    assert.ok(evts.some((e) => e.type === "run.resumed"));
    assert.ok(evts.some((e) => e.type === "step.replayed" && e.path === "wf/one"));
    // history stays honest: the original failure is still in the log
    assert.ok(evts.some((e) => e.type === "run.error"));
    assert.ok(evts.some((e) => e.type === "run.end"));
    assert.equal(store.getSummary("wf", "r1")?.status, "success"); // superseded
  });

  it("re-runs only the failed foreach iteration; completed ones replay by #i path", async () => {
    let failOnce = true;
    const executed: number[] = [];
    const failAt2 = defineStep({
      type: "failAt2",
      input: z.object({ idx: z.number() }),
      output: z.any(),
      async run(cfg) {
        if (cfg.idx === 2 && failOnce) {
          failOnce = false;
          throw new Error("boom at 2");
        }
        executed.push(cfg.idx);
        return cfg.idx * 10;
      },
    });
    const store = new MemoryRunStore();
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step("each", "foreach", {
          items: [0, 1, 2, 3],
          body: step("body", "failAt2", { idx: "{{ $index }}" }),
        }),
      ],
    });
    const registry = reg({ failAt2 });

    const first = await runWorkflow(wf, {}, registry, { runId: "r1", store });
    assert.equal(first.status, "error");
    assert.deepEqual(executed, [0, 1]); // 2 failed, 3 never ran

    const journal = buildJournal(store.getEvents("wf", "r1"));
    const second = await runWorkflow(wf, {}, registry, {
      runId: "r1",
      store,
      journal,
      resume: true,
    });
    assert.equal(second.status, "success");
    assert.deepEqual(second.output, [0, 10, 20, 30]);
    assert.deepEqual(executed, [0, 1, 2, 3]); // 0,1 NOT re-executed

    const replayed = store
      .getEvents("wf", "r1")
      .filter((e) => e.type === "step.replayed")
      .map((e) => e.path);
    assert.deepEqual(replayed.sort(), ["wf/each#0", "wf/each#1"]);
  });

  it("replays completed loop iterations and re-evaluates `until` against replayed $current", async () => {
    let calls = 0;
    let failOnce = true;
    const inc = defineStep({
      type: "inc",
      input: z.any(),
      output: z.number(),
      async run() {
        calls++;
        if (calls === 3 && failOnce) {
          failOnce = false;
          throw new Error("boom at iteration 2");
        }
        return calls;
      },
    });
    const store = new MemoryRunStore();
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step("l", "loop", {
          maxIterations: 10,
          until: "{{ $current >= 4 }}",
          body: step("body", "inc", {}),
        }),
      ],
    });
    const registry = reg({ inc });

    const first = await runWorkflow(wf, {}, registry, { runId: "r1", store });
    assert.equal(first.status, "error"); // died on iteration index 2 (call 3)

    const journal = buildJournal(store.getEvents("wf", "r1"));
    const second = await runWorkflow(wf, {}, registry, {
      runId: "r1",
      store,
      journal,
      resume: true,
    });
    assert.equal(second.status, "success");
    assert.equal(second.output, 4);
    // iterations 0 and 1 replayed; 2 and 3 executed live (calls 3 → failed, then 4, 5... )
    const replayed = store
      .getEvents("wf", "r1")
      .filter((e) => e.type === "step.replayed")
      .map((e) => e.path);
    assert.deepEqual(replayed.sort(), ["wf/l#0", "wf/l#1"]);
  });

  it("reconstructs skip/gate logic from replayed outputs", async () => {
    const flakey = createFlakeyStep(1);
    const ran: string[] = [];
    const record = defineStep({
      type: "record",
      input: z.object({ tag: z.string() }),
      output: z.string(),
      async run(cfg) {
        ran.push(cfg.tag);
        return cfg.tag;
      },
    });
    const store = new MemoryRunStore();
    const wf = flow("wf", {
      input: z.any(),
      steps: [
        step("check", "value", { result: false }), // the boolean gate
        step("yes", "record", { tag: "yes" }, { depends: ["check"], when: true }),
        step("no", "record", { tag: "no" }, { depends: ["check"], when: false }),
        step("after", "flakey", {}, { depends: ["yes", "no"] }),
      ],
    });
    const registry = reg({ record, flakey: flakey.stepDef });

    const first = await runWorkflow(wf, {}, registry, { runId: "r1", store });
    assert.equal(first.status, "error");
    assert.deepEqual(ran, ["no"]);

    const journal = buildJournal(store.getEvents("wf", "r1"));
    const second = await runWorkflow(wf, {}, registry, {
      runId: "r1",
      store,
      journal,
      resume: true,
    });
    assert.equal(second.status, "success");
    // gate + `no` replayed; `yes` skipped AGAIN (reconstructed, not run)
    assert.deepEqual(ran, ["no"]);
    const resumedEvents = store.getEvents("wf", "r1");
    const skips = resumedEvents.filter((e) => e.type === "step.skipped" && e.path === "wf/yes");
    assert.equal(skips.length, 2); // one per invocation
  });

  it("hands a step its own synthetic-iteration journal slice as ctx.journal", async () => {
    const seenJournals: Array<Record<string, unknown> | undefined> = [];
    let failOnce = true;
    const gens = defineStep({
      type: "gens",
      input: z.any(),
      output: z.any(),
      async run(_cfg, ctx) {
        seenJournals.push(ctx.journal);
        const done: number[] = [];
        for (let g = 0; g < 3; g++) {
          const key = `${ctx.path}#${g}`;
          if (ctx.journal && key in ctx.journal) {
            done.push(ctx.journal[key] as number);
            continue; // completed generation — skip
          }
          if (g === 2 && failOnce) {
            failOnce = false;
            throw new Error("boom at gen 2");
          }
          await ctx.emit({
            ts: new Date().toISOString(),
            runId: ctx.runId,
            path: key,
            type: "step.end",
            output: g * 100,
            iteration: g,
          });
          done.push(g * 100);
        }
        return done;
      },
    });
    const store = new MemoryRunStore();
    const wf = flow("wf", {
      input: z.any(),
      steps: [step("evolve", "gens", {})],
    });
    const registry = reg({ gens });

    const first = await runWorkflow(wf, {}, registry, { runId: "r1", store });
    assert.equal(first.status, "error");
    assert.equal(seenJournals[0], undefined);

    const journal = buildJournal(store.getEvents("wf", "r1"));
    const second = await runWorkflow(wf, {}, registry, {
      runId: "r1",
      store,
      journal,
      resume: true,
    });
    assert.equal(second.status, "success");
    assert.deepEqual(second.output, [0, 100, 200]);
    // resume handed the step exactly its two completed generations
    assert.deepEqual(Object.keys(seenJournals[1] ?? {}).sort(), ["wf/evolve#0", "wf/evolve#1"]);
  });
});

// ── Crash hardening: torn tail + tail reopening ────────────────────────────

describe("a run that would not end by itself", () => {
  const failing = defineStep({ type: "failing", input: z.any(), output: z.any(), async run() { throw new Error("the step broke"); } });

  it("a store write that fails while the run records its end: the run still ends, as an error, never stale", async () => {
    let refused = false;
    const store = new (class extends MemoryRunStore {
      override async append(workflow: string, runId: string, event: RunEvent) {
        if (event.type === "run.error" && !refused) {
          refused = true;
          throw new Error("disk full");
        }
        return super.append(workflow, runId, event);
      }
    })();
    const wf = flow("ends", { input: z.any(), steps: [step("a", "failing", {})] });
    const quiet = console.error;
    console.error = () => {};
    try {
      await assert.rejects(runWorkflow(wf, {}, reg({ failing }), { store, runId: "r1" }), /disk full/);
    } finally {
      console.error = quiet;
    }
    const events = store.getEvents("ends", "r1");
    assert.deepEqual(events.map((e) => e.type), ["run.start", "step.start", "step.error", "run.error"]);
    assert.equal(events[3]!.error?.message, "disk full");
    assert.equal(store.getSummary("ends", "r1")?.status, "error");
  });

  it("a resume whose launch failed after clearing the summary gets its old end back; a run never started gets nothing", async () => {
    const store = new MemoryRunStore();
    const at = new Date().toISOString();
    await store.append("wf", "r2", { ts: at, runId: "r2", path: "wf", type: "run.start", input: { x: 1 }, actor: "ann" });
    await store.append("wf", "r2", { ts: at, runId: "r2", path: "wf", type: "run.error", error: { message: "first failure" } });
    await settleUnfinishedRun(store, "wf", "r2", new Error("the resume's launch failed"));
    const summary = store.getSummary("wf", "r2");
    assert.equal(summary?.status, "error");
    assert.equal(summary?.error?.message, "first failure");
    assert.equal(summary?.actor, "ann");
    assert.equal(store.getEvents("wf", "r2").length, 2, "nothing appended to a log that already ends");

    await settleUnfinishedRun(store, "wf", "r3", new Error("never started"));
    assert.equal(store.getEvents("wf", "r3").length, 0);
    assert.equal(store.getSummary("wf", "r3"), undefined);
  });
});

describe("tree linkage on disk", () => {
  it("run.start records parentRunId for a nested run, nothing for a root", async () => {
    const store = new MemoryRunStore();
    const wf = flow("leaf", { input: z.any(), steps: [step("a", "value", { result: 1 })] });
    const registry = { value: valueStep } as StepRegistry;
    const parent = new RunController("parent-run", "parent-wf");
    const child = new RunController("child-run", "leaf", parent);
    await runWorkflow(wf, {}, registry, { runId: "child-run", store, controller: child });
    await runWorkflow(wf, {}, registry, { runId: "root-run", store, controller: parent });
    const childStart = (await store.getRunEvents("leaf", "child-run")).find((e) => e.type === "run.start")!;
    const rootStart = (await store.getRunEvents("leaf", "root-run")).find((e) => e.type === "run.start")!;
    assert.equal(childStart.parentRunId, "parent-run");
    assert.equal(rootStart.parentRunId, undefined);
  });
});

describe("crash hardening", () => {
  it("getRunEvents skips an unparseable trailing line (torn tail)", async () => {
    const dir = join(tmpdir(), `strut-test-${randomUUID()}`);
    const store = new FileRunStore(dir);
    await store.append("wf", "r1", {
      ts: "t",
      runId: "r1",
      path: "wf",
      type: "run.start",
      input: {},
    });
    await store.append("wf", "r1", {
      ts: "t",
      runId: "r1",
      path: "wf/a",
      type: "step.end",
      output: 1,
    });
    // Simulate a SIGKILL mid-append: truncated JSON, no newline.
    await appendFile(
      join(dir, "workflows", "wf", "runs", "r1", "events.jsonl"),
      '{"ts":"t","runId":"r1","path":"wf/b","type":"step.e',
      "utf-8",
    );
    const events = await store.getRunEvents("wf", "r1");
    assert.equal(events.length, 2);
    assert.equal(events[1]!.path, "wf/a");
    await rm(dir, { recursive: true, force: true });
  });

  it("repairLog truncates a torn tail so the next append lands on its own line", async () => {
    const dir = join(tmpdir(), `strut-test-${randomUUID()}`);
    const store = new FileRunStore(dir);
    const ev = (type: RunEvent["type"], path: string, extra: Partial<RunEvent> = {}) =>
      ({ ts: "t", runId: "r1", path, type, ...extra }) as RunEvent;
    await store.append("wf", "r1", ev("run.start", "wf", { input: {} }));
    await store.append("wf", "r1", ev("step.end", "wf/a", { output: 1 }));
    const file = join(dir, "workflows", "wf", "runs", "r1", "events.jsonl");
    // SIGKILL mid-append: a large step.end cut off with no newline.
    await appendFile(file, '{"ts":"t","runId":"r1","path":"wf/b","type":"step.end","output":"' + "x".repeat(200_000), "utf-8");

    assert.equal(await store.repairLog("wf", "r1"), true);
    assert.equal(await store.repairLog("wf", "r1"), false); // idempotent

    // What a durable resume does next: append past the crash point.
    await store.append("wf", "r1", ev("run.resumed", "wf"));
    await store.append("wf", "r1", ev("step.replayed", "wf/a", { output: 1 }));
    const events = await store.getRunEvents("wf", "r1");
    assert.deepEqual(
      events.map((e) => e.type),
      ["run.start", "step.end", "run.resumed", "step.replayed"],
    );
    const tailed: string[] = [];
    for await (const e of store.tailEvents("wf", "r1", { intervalMs: 10, signal: AbortSignal.timeout(300) })) {
      tailed.push(e.type);
    }
    assert.deepEqual(tailed, ["run.start", "step.end", "run.resumed", "step.replayed"]);
    await rm(dir, { recursive: true, force: true });
  });

  it("getRunEvents and tailEvents skip a corrupt line anywhere (a log never becomes unreadable)", async () => {
    const dir = join(tmpdir(), `strut-test-${randomUUID()}`);
    const store = new FileRunStore(dir);
    const ev = (type: RunEvent["type"], path: string) => ({ ts: "t", runId: "r1", path, type }) as RunEvent;
    await store.append("wf", "r1", ev("run.start", "wf"));
    const file = join(dir, "workflows", "wf", "runs", "r1", "events.jsonl");
    // A torn fragment that a later append got glued onto (the pre-repairLog failure mode).
    await appendFile(file, '{"ts":"t","runId":"r1","path":"wf/b","type":"step.e{"ts":"t","type":"run.resumed"}\n', "utf-8");
    await store.append("wf", "r1", ev("run.end", "wf"));

    const events = await store.getRunEvents("wf", "r1");
    assert.deepEqual(events.map((e) => e.type), ["run.start", "run.end"]);
    const tailed: string[] = [];
    for await (const e of store.tailEvents("wf", "r1", { intervalMs: 10 })) tailed.push(e.type);
    assert.deepEqual(tailed, ["run.start", "run.end"]);
    await rm(dir, { recursive: true, force: true });
  });

  it("tailEvents scans past run.error when a run.resumed follows (historical reopen)", async () => {
    const dir = join(tmpdir(), `strut-test-${randomUUID()}`);
    const store = new FileRunStore(dir);
    const base = { ts: "t", runId: "r1" };
    const log: RunEvent[] = [
      { ...base, path: "wf", type: "run.start", input: {} },
      { ...base, path: "wf/a", type: "step.end", output: 1 },
      { ...base, path: "wf", type: "run.error", error: { message: "boom" } },
      { ...base, path: "wf", type: "run.resumed" },
      { ...base, path: "wf/a", type: "step.replayed", output: 1 },
      { ...base, path: "wf", type: "run.end", output: "ok" },
    ];
    for (const e of log) await store.append("wf", "r1", e);

    const seen: string[] = [];
    for await (const e of store.tailEvents("wf", "r1", { intervalMs: 10 })) {
      seen.push(e.type);
    }
    assert.deepEqual(seen, [
      "run.start",
      "step.end",
      "run.error",
      "run.resumed",
      "step.replayed",
      "run.end",
    ]);
    await rm(dir, { recursive: true, force: true });
  });

  it("tailEvents still terminates at a plain terminal event with nothing after it", async () => {
    const dir = join(tmpdir(), `strut-test-${randomUUID()}`);
    const store = new FileRunStore(dir);
    await store.append("wf", "r1", {
      ts: "t",
      runId: "r1",
      path: "wf",
      type: "run.cancelled",
    });
    const seen: string[] = [];
    for await (const e of store.tailEvents("wf", "r1", { intervalMs: 10 })) {
      seen.push(e.type);
    }
    assert.deepEqual(seen, ["run.cancelled"]);
    await rm(dir, { recursive: true, force: true });
  });
});

// ── HTTP endpoints: cancel / pause / resume ────────────────────────────────

describe("run control endpoints", () => {
  async function makeServer(steps: Record<string, unknown>, services?: Record<string, unknown>, extra: { resumeMaxLogBytes?: number } = {}) {
    const dir = join(tmpdir(), `strut-test-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const workspace = new WorkspaceManager(dir);
    const registry = {
      value: valueStep,
      ...steps,
    } as StepRegistry;
    const strut = await createStrut({
      workspace,
      registry,
      serveUi: false,
      enableChat: false,
      autoResume: false, // exercised explicitly via strut.autoResumeStaleRuns()
      ...(services ? { services } : {}),
      ...extra,
    });
    const store = strut.store as FileRunStore;
    const cleanup = () => rm(dir, { recursive: true, force: true });
    return { strut, workspace, store, dir, cleanup };
  }

  /** Poll a run's log until `pred` holds. */
  async function waitForLog(
    store: FileRunStore,
    wf: string,
    runId: string,
    pred: (events: RunEvent[]) => boolean,
  ) {
    const deadline = Date.now() + 3000;
    for (;;) {
      if (pred(await store.getRunEvents(wf, runId))) return;
      if (Date.now() > deadline) throw new Error("waitForLog timed out");
      await sleep(10);
    }
  }

  async function waitForSummary(store: FileRunStore, wf: string, runId: string, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const s = await store.getRunSummary(wf, runId);
      if (s) return s;
      if (Date.now() > deadline) throw new Error("summary never appeared");
      await sleep(10);
    }
  }

  /** Poll until a RESUMED run has been finalized again: its summary's
   *  `finishedAt` moves past `prev`. The summary is rewritten (tmp + rename)
   *  AFTER `run.end` is appended, so a test that waits on the log or on a
   *  step's counter and then removes the directory races that write — rm
   *  failed with ENOTEMPTY on the run's directory under load. */
  async function waitForRefinalize(store: FileRunStore, wf: string, runId: string, prev: string) {
    const deadline = Date.now() + 3000;
    for (;;) {
      const s = await store.getRunSummary(wf, runId);
      if (s && s.finishedAt !== prev) return s;
      if (Date.now() > deadline) throw new Error("resumed run never finalized");
      await sleep(10);
    }
  }

  it("a run that has finished but is still tearing down never reads as live", async () => {
    // A slow `onRunEnd` holds the controller registered after the summary is
    // written — the window a control request used to see as "live".
    const { strut, workspace, store, cleanup } = await makeServer({}, {
      onRunEnd: () => sleep(300),
    });
    await workspace.publishWorkflow("settling", "v1", { steps: [{ id: "a", type: "value", config: { result: 1 } }] });
    const launch = await strut.app.request("/workflows/settling/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    const { runId } = (await launch.json()) as { runId: string };
    assert.equal((await waitForSummary(store, "settling", runId)).status, "success");

    const resume = await strut.app.request(`/workflows/settling/runs/${runId}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(resume.status, 400); // completed — not an "in-memory resume"
    const types = (await store.getRunEvents("settling", runId)).map((e) => e.type);
    assert.equal(types.includes("run.resumed"), false);
    await cleanup();
  });

  it("POST cancel stops a live run tree; 404 unknown; 409 terminal", async () => {
    const gate = createGateStep();
    const { strut, workspace, store, cleanup } = await makeServer({ gate: gate.stepDef });
    try {
      await workspace.publishWorkflowByContent(
        "cancellable",
        [
          "name: cancellable",
          "steps:",
          "  - id: a",
          "    type: gate",
          "    config: { name: a }",
          "  - id: b",
          "    type: gate",
          "    config: { name: b }",
        ].join("\n"),
      );

      // 404 for an unknown run
      const notFound = await strut.app.request("/workflows/cancellable/runs/9999/cancel", {
        method: "POST",
      });
      assert.equal(notFound.status, 404);

      const launch = await strut.app.request("/workflows/cancellable/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      assert.equal(launch.status, 202);
      const { runId } = (await launch.json()) as { runId: string };

      await gate.waitForStart("a");
      const cancel = await strut.app.request(`/workflows/cancellable/runs/${runId}/cancel`, {
        method: "POST",
      });
      assert.equal(cancel.status, 202);
      gate.release("a");

      const summary = await waitForSummary(store, "cancellable", runId);
      assert.equal(summary.status, "cancelled");
      assert.ok(!gate.started.includes("b")); // subtree stopped at the boundary

      // 409 once terminal
      const again = await strut.app.request(`/workflows/cancellable/runs/${runId}/cancel`, {
        method: "POST",
      });
      assert.equal(again.status, 409);
    } finally {
      await cleanup();
    }
  });

  it("POST cancel { force: true } ends a run whose step never returns; run/cancel and the chat relay carry force", async () => {
    const hang = defineStep({ type: "hang", input: z.any(), output: z.any(), run: () => new Promise(() => {}) });
    const { strut, workspace, store, cleanup } = await makeServer({ hang, "run/cancel": runCancelStep });
    try {
      await workspace.publishWorkflowByContent(
        "stuck",
        ["name: stuck", "steps:", "  - id: a", "    type: hang", "    config: {}"].join("\n"),
      );
      const launch = async () => {
        const r = await strut.app.request("/workflows/stuck/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: {} }),
        });
        return ((await r.json()) as { runId: string }).runId;
      };
      const cancel = (runId: string, body?: unknown) =>
        strut.app.request(`/workflows/stuck/runs/${runId}/cancel`, {
          method: "POST",
          ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
        });

      // HTTP: plain cancel leaves it cancelling; force finishes it.
      const r1 = await launch();
      await sleep(50);
      assert.equal((await cancel(r1)).status, 202);
      await sleep(100);
      assert.equal(await store.getRunSummary("stuck", r1), null);
      assert.equal((await cancel(r1, { force: true })).status, 202);
      assert.equal((await waitForSummary(store, "stuck", r1)).status, "cancelled");

      // The run/cancel step's service door, `force` passed through.
      const r2 = await launch();
      await sleep(50);
      await workspace.publishWorkflowByContent(
        "killer",
        [
          "name: killer",
          "steps:",
          "  - id: k",
          "    type: run/cancel",
          "    config: { workflow: stuck, runId: \"{{ input.runId }}\", force: true }",
        ].join("\n"),
      );
      const k = await strut.app.request("/workflows/killer/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: { runId: r2 } }),
      });
      const killerId = ((await k.json()) as { runId: string }).runId;
      assert.equal((await waitForSummary(store, "killer", killerId)).status, "success");
      assert.equal((await waitForSummary(store, "stuck", r2)).status, "cancelled");
    } finally {
      await cleanup();
    }
  });

  it("a peer controls the runs a peer launched, and only those (plans/federation.md §3)", async () => {
    const saved = { api: process.env["STRUT_API_KEY"], peer: process.env["STRUT_PEER_KEY"] };
    process.env["STRUT_API_KEY"] = "deploy-key";
    process.env["STRUT_PEER_KEY"] = "peer-key";
    const gate = createGateStep();
    const { strut, workspace, store, cleanup } = await makeServer({ gate: gate.stepDef });
    const post = (path: string, key: string, body: unknown = {}, headers: Record<string, string> = {}) =>
      strut.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...headers },
        body: JSON.stringify(body),
      });
    const startOf = async (wf: string, runId: string) =>
      (await store.getRunEvents(wf, runId)).find((e) => e.type === "run.start")!;
    try {
      for (const wf of ["mine", "theirs"]) {
        await workspace.publishWorkflowByContent(
          wf,
          // Two steps: a cancel lands on the checkpoint between them.
          [`name: ${wf}`, "peer: true", "steps:", "  - id: a", "    type: gate", `    config: { name: ${wf} }`, "  - id: b", "    type: value", "    config: { result: 1 }"].join("\n"),
        );
      }

      // A peer's launch is stamped, and names the person it is for. Its
      // cancel right after the launch — maybe before run.start is in the
      // log — is honored.
      const launch = await post("/workflows/mine/run", "peer-key", { input: {} }, { "x-strut-actor": "alice-1" });
      assert.equal(launch.status, 202);
      const { runId: mine } = (await launch.json()) as { runId: string };
      assert.equal((await post(`/workflows/mine/runs/${mine}/cancel`, "peer-key")).status, 202);
      gate.release("mine");
      assert.equal((await waitForSummary(store, "mine", mine)).status, "cancelled");
      const start = await startOf("mine", mine);
      assert.equal(start.origin, "peer");
      assert.equal(start.actor, "alice-1");

      // A run the deployment launched is not the peer's to control.
      const { runId: theirs } = (await (await post("/workflows/theirs/run", "deploy-key", { input: {} })).json()) as { runId: string };
      await gate.waitForStart("theirs");
      assert.equal((await startOf("theirs", theirs)).origin, undefined);
      for (const action of ["cancel", "pause", "resume"]) {
        assert.equal((await post(`/workflows/theirs/runs/${theirs}/${action}`, "peer-key")).status, 403, action);
      }
      assert.equal((await post(`/workflows/theirs/runs/${theirs}/cancel`, "deploy-key")).status, 202);
      gate.release("theirs");
      assert.equal((await waitForSummary(store, "theirs", theirs)).status, "cancelled");
      assert.equal((await post(`/workflows/theirs/runs/${theirs}/resume`, "peer-key")).status, 403, "nor its durable resume");

      // The peer's own run resumes, and finishes.
      assert.equal((await post(`/workflows/mine/runs/${mine}/resume`, "peer-key")).status, 202);
      await waitForLog(store, "mine", mine, (events) => events.some((e) => e.type === "run.end"));

      // A version's launch is a peer's launch too.
      const versioned = await post("/workflows/mine/v1/run", "peer-key", { input: {} });
      assert.equal(versioned.status, 202);
      const { runId: pinned } = (await versioned.json()) as { runId: string };
      assert.equal((await waitForSummary(store, "mine", pinned)).status, "success");
      assert.equal((await startOf("mine", pinned)).origin, "peer");
    } finally {
      for (const [name, value] of [["STRUT_API_KEY", saved.api], ["STRUT_PEER_KEY", saved.peer]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await cleanup();
    }
  });

  it("what a peer may launch: a workflow that says `peer: true`, as published, its job and sessions kept apart (plans/federation.md §3)", async () => {
    const saved = { api: process.env["STRUT_API_KEY"], peer: process.env["STRUT_PEER_KEY"] };
    process.env["STRUT_API_KEY"] = "deploy-key";
    process.env["STRUT_PEER_KEY"] = "peer-key";
    // What a run's steps see of its job and of a session they open.
    const opener = defineStep({
      type: "opener",
      description: "opens a session and reports its id and the run's job",
      input: z.object({ session: z.string() }),
      output: z.any(),
      async run(cfg, ctx) {
        const s = await (ctx.services as { sessions: SessionsCapability }).sessions.open(cfg.session, { runId: ctx.runId, path: ctx.path });
        s.release();
        return { session: s.id, job: ctx.job ?? null };
      },
    });
    const { strut, workspace, store, cleanup } = await makeServer({ opener });
    const post = async (path: string, key: string, body: unknown) => {
      const res = await strut.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as { runId?: string; error?: string } };
    };
    const yaml = (name: string, peer: boolean) =>
      [`name: ${name}`, ...(peer ? ["peer: true"] : []), "steps:", "  - id: o", "    type: opener", '    config: { session: "{{ input.session }}" }'].join("\n");
    try {
      await workspace.publishWorkflowByContent("closed", yaml("closed", false));
      // v1 is closed; v2, the active one, is open.
      await workspace.publishWorkflowByContent("open", yaml("open", false));
      await workspace.publishWorkflowByContent("open", yaml("open", true));
      const input = { session: "s1" };

      // Only a workflow whose YAML says so — and only the version that says so.
      const closed = await post("/workflows/closed/run", "peer-key", { input });
      assert.equal(closed.status, 403);
      assert.match(closed.body.error!, /"closed" is not open to peers/);
      assert.equal((await post("/workflows/open/v1/run", "peer-key", { input })).status, 403, "v1 does not say it");
      assert.equal((await post("/workflows/nope/run", "peer-key", { input })).status, 404);
      const local = await post("/workflows/closed/run", "deploy-key", { input });
      assert.equal(local.status, 202, "the deployment launches it as before");
      assert.equal((await waitForSummary(store, "closed", local.body.runId!)).status, "success");

      // As published: nothing that changes how it runs.
      for (const extra of [{ params: { session: "x" } }, { paramOverrides: { child: { x: 1 } } }, { runId: "1700000000000" }, { settings: { privacy: "off" } }]) {
        const refused = await post("/workflows/open/run", "peer-key", { input, ...extra });
        assert.equal(refused.status, 403, JSON.stringify(extra));
        assert.match(refused.body.error!, new RegExp(`drop ${Object.keys(extra)[0]}`));
      }
      assert.deepEqual(await store.listRuns("open"), [], "nothing launched");

      // Its job and its sessions are its own: what the peer names is kept
      // under peer/, never a local job's or a local thread.
      const launched = await post("/workflows/open/run", "peer-key", { input, job: "j1" });
      assert.equal(launched.status, 202);
      const theirs = await waitForSummary(store, "open", launched.body.runId!);
      assert.equal(theirs.status, "success", JSON.stringify(theirs.error));
      assert.deepEqual(theirs.output, { session: "peer/s1", job: "peer/j1" });
      const start = (await store.getRunEvents("open", launched.body.runId!)).find((e) => e.type === "run.start")!;
      assert.equal(start.origin, "peer");
      assert.equal(start.job, "peer/j1");
      const ours = await post("/workflows/open/run", "deploy-key", { input, job: "j1" });
      assert.deepEqual((await waitForSummary(store, "open", ours.body.runId!)).output, { session: "s1", job: "j1" });

      // A thread named after the job — the builder's `input.session ||
      // $job` — is the job's own id there, `peer/<job>`: the job arrives
      // namespaced, and the session is not namespaced a second time.
      await workspace.publishWorkflowByContent(
        "openjob",
        ["name: openjob", "peer: true", "steps:", "  - id: o", "    type: opener", '    config: { session: "{{ input.session || $job }}" }'].join("\n"),
      );
      const byJob = await post("/workflows/openjob/run", "peer-key", { input: {}, job: "j2" });
      assert.equal(byJob.status, 202);
      assert.deepEqual((await waitForSummary(store, "openjob", byJob.body.runId!)).output, { session: "peer/j2", job: "peer/j2" });

      // The flag reads back with the flow.
      const flowRes = await strut.app.request("/workflows/open/flow", { headers: { authorization: "Bearer deploy-key" } });
      assert.equal(((await flowRes.json()) as { peer?: boolean }).peer, true);
    } finally {
      for (const [name, value] of [["STRUT_API_KEY", saved.api], ["STRUT_PEER_KEY", saved.peer]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await cleanup();
    }
  });

  it("a person's credential: `peer: person` opens only to it, its actor is the token's, and its run opens that person's own sessions (plans/chained-orchestrators.md §2)", async () => {
    const saved = { api: process.env["STRUT_API_KEY"], peer: process.env["STRUT_PEER_KEY"] };
    process.env["STRUT_API_KEY"] = "deploy-key";
    process.env["STRUT_PEER_KEY"] = "peer-key";
    let failing = true;
    const opener = defineStep({
      type: "opener",
      description: "opens a session and reports its id, the run's job and actor",
      input: z.object({ session: z.string() }),
      output: z.any(),
      async run(cfg, ctx) {
        const s = await (ctx.services as { sessions: SessionsCapability }).sessions.open(cfg.session, { runId: ctx.runId, path: ctx.path });
        s.release();
        return { session: s.id, job: ctx.job ?? null, actor: ctx.actor ?? null };
      },
    });
    const flaky = defineStep({
      type: "flaky",
      description: "fails until told otherwise",
      input: z.any(),
      output: z.any(),
      async run() {
        if (failing) throw new Error("not yet");
        return { ok: true };
      },
    });
    const { strut, workspace, store, cleanup } = await makeServer({ opener, flaky });
    const post = async (path: string, headers: Record<string, string>, body: unknown) => {
      const res = await strut.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as { runId?: string; error?: string; token?: string } };
    };
    const as = (key: string, actor?: string) => ({ authorization: `Bearer ${key}`, ...(actor ? { "x-strut-actor": actor } : {}) });
    const yaml = (name: string, peer: string) =>
      [`name: ${name}`, `peer: ${peer}`, "steps:", "  - id: o", "    type: opener", '    config: { session: "{{ input.session }}" }'].join("\n");
    const outputOf = async (wf: string, res: { status: number; body: { runId?: string; error?: string } }) => {
      assert.equal(res.status, 202, res.body.error);
      const summary = await waitForSummary(store, wf, res.body.runId!);
      assert.equal(summary.status, "success", JSON.stringify(summary.error));
      return summary.output as { session: string; job: string | null; actor: string | null };
    };
    try {
      // Minted by the deployment, never by a peer.
      const minted = await post("/peers/tokens", as("deploy-key"), { actor: "tom-1" });
      assert.equal(minted.status, 200);
      const tom = minted.body.token!;
      assert.match(tom, /^strut-person\./);
      assert.equal((await post("/peers/tokens", as("peer-key"), { actor: "tom-1" })).status, 403);
      assert.equal((await post("/peers/tokens", as(tom), { actor: "ann-2" })).status, 403);
      assert.equal((await post("/peers/tokens", as("deploy-key"), {})).status, 400);
      assert.equal((await post("/peers/tokens", as("deploy-key"), { actor: "ann-2", days: 0 })).status, 400);
      const ann = (await post("/peers/tokens", as("deploy-key"), { actor: "ann-2", days: 7 })).body.token!;

      await workspace.publishWorkflowByContent("chat", yaml("chat", "person"));
      await workspace.publishWorkflowByContent("lookup", yaml("lookup", "true"));

      // A strut's credential naming tom is refused outright.
      const byStrut = await post("/workflows/chat/run", as("peer-key", "tom-1"), { input: { session: "tom-1/acme" } });
      assert.equal(byStrut.status, 403);
      assert.match(byStrut.body.error!, /open to a person's credential only/);
      assert.equal((await post("/workflows/chat/v1/run", as("peer-key", "tom-1"), { input: { session: "tom-1/acme" } })).status, 403);

      // Tom's own opens tom's thread as it is, whatever the header says; his job stays a peer's.
      const own = await post("/workflows/chat/run", as(tom, "ann-2"), { input: { session: "tom-1/acme" }, job: "j1" });
      assert.deepEqual(await outputOf("chat", own), { session: "tom-1/acme", job: "peer/j1", actor: "tom-1" });
      const start = (await store.getRunEvents("chat", own.body.runId!)).find((e) => e.type === "run.start")!;
      assert.equal(start.origin, "peer");
      assert.equal(start.peerPerson, true);
      assert.equal(start.actor, "tom-1");
      // The thread a local launch for tom opens is the same one.
      assert.equal((await outputOf("chat", await post("/workflows/chat/run", as("deploy-key", "tom-1"), { input: { session: "tom-1/acme" } }))).session, "tom-1/acme");
      // His bare id is his too; anyone else's id stays in peer/.
      for (const [session, expected] of [["tom-1", "tom-1"], ["ann-2/acme", "peer/ann-2/acme"], ["tom-10/acme", "peer/tom-10/acme"]] as const) {
        assert.equal((await outputOf("chat", await post("/workflows/chat/run", as(tom), { input: { session } }))).session, expected, session);
      }

      // `peer: true` takes either credential; only the person's opens the person's thread.
      assert.equal((await outputOf("lookup", await post("/workflows/lookup/run", as("peer-key", "tom-1"), { input: { session: "tom-1/acme" } }))).session, "peer/tom-1/acme");
      assert.equal((await outputOf("lookup", await post("/workflows/lookup/run", as(tom), { input: { session: "tom-1/acme" } }))).session, "tom-1/acme");

      // A run a person's credential launched is resumed by that person's alone.
      await workspace.publishWorkflowByContent("flaky", ["name: flaky", "peer: person", "steps:", "  - id: f", "    type: flaky"].join("\n"));
      const failed = await post("/workflows/flaky/run", as(tom), { input: {} });
      assert.equal(failed.status, 202);
      const first = await waitForSummary(store, "flaky", failed.body.runId!);
      assert.equal(first.status, "error");
      const resume = (headers: Record<string, string>) => post(`/workflows/flaky/runs/${failed.body.runId}/resume`, headers, {});
      assert.match((await resume(as(ann))).body.error!, /only the same person's/);
      assert.equal((await resume(as("peer-key", "tom-1"))).status, 403);
      failing = false;
      assert.equal((await resume(as(tom))).status, 202);
      assert.equal((await waitForRefinalize(store, "flaky", failed.body.runId!, first.finishedAt!)).status, "success");

      // The flag reads back with the flow.
      const flowRes = await strut.app.request("/workflows/chat/flow", { headers: as("deploy-key") });
      assert.equal(((await flowRes.json()) as { peer?: unknown }).peer, "person");
    } finally {
      for (const [name, value] of [["STRUT_API_KEY", saved.api], ["STRUT_PEER_KEY", saved.peer]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await cleanup();
    }
  });

  it("POST pause parks a run (listing shows paused, log records the gap); resume releases it", async () => {
    const gate = createGateStep();
    const { strut, workspace, store, cleanup } = await makeServer({ gate: gate.stepDef });
    try {
      await workspace.publishWorkflowByContent(
        "pausable",
        [
          "name: pausable",
          "steps:",
          "  - id: a",
          "    type: gate",
          "    config: { name: a }",
          "  - id: b",
          "    type: value",
          "    config: { result: done }",
        ].join("\n"),
      );

      const launch = await strut.app.request("/workflows/pausable/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      const { runId } = (await launch.json()) as { runId: string };

      await gate.waitForStart("a");
      const pause = await strut.app.request(`/workflows/pausable/runs/${runId}/pause`, {
        method: "POST",
      });
      assert.equal(pause.status, 202);
      gate.release("a");

      // Parked between a and b: no summary, listing reports paused.
      await sleep(50);
      assert.equal(await store.getRunSummary("pausable", runId), null);
      const listing = await strut.app.request("/workflows/pausable/runs");
      const runs = (await listing.json()) as Array<{ runId: string; status: string }>;
      assert.equal(runs.find((r) => r.runId === runId)?.status, "paused");

      const resume = await strut.app.request(`/workflows/pausable/runs/${runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(resume.status, 202);

      const summary = await waitForSummary(store, "pausable", runId);
      assert.equal(summary.status, "success");
      const evts = await store.getRunEvents("pausable", runId);
      assert.ok(evts.some((e) => e.type === "run.paused"));
      // An unpause, marked so the crash-loop guard never counts it (§5.3).
      assert.ok(evts.some((e) => e.type === "run.resumed" && e.live === true));
    } finally {
      await cleanup();
    }
  });

  it("a durably resumed run reads as live, never as the outcome it is resumed from", async () => {
    const flakey = createFlakeyStep(1);
    const gate = createGateStep();
    const { strut, workspace, store, cleanup } = await makeServer({ flakey: flakey.stepDef, gate: gate.stepDef });
    try {
      await workspace.publishWorkflowByContent(
        "again",
        ["name: again", "steps:", "  - id: one", "    type: flakey", "  - id: two", "    type: gate", "    config: { name: two }"].join("\n"),
      );
      const launch = await strut.app.request("/workflows/again/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      const { runId } = (await launch.json()) as { runId: string };
      assert.equal((await waitForSummary(store, "again", runId)).status, "error");

      const resume = await strut.app.request(`/workflows/again/runs/${runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(resume.status, 202);
      await gate.waitForStart("two");
      // The failed attempt's summary is gone: the run, the list and the
      // store all say it is running again.
      assert.equal(await store.getRunSummary("again", runId), null);
      const one = (await (await strut.app.request(`/workflows/again/runs/${runId}`)).json()) as { status: string };
      assert.equal(one.status, "running");
      const list = (await (await strut.app.request("/workflows/again/runs")).json()) as Array<{ runId: string; status: string }>;
      assert.equal(list.find((r) => r.runId === runId)?.status, "running");

      gate.release("two");
      assert.equal((await waitForSummary(store, "again", runId)).status, "success");
    } finally {
      await cleanup();
    }
  });

  it("a job's run with no summary and no live controller reads as stale, in its runs and its threads", async () => {
    const { strut, workspace, store, dir, cleanup } = await makeServer({});
    try {
      await workspace.publishWorkflow("jobbed", "v1", { steps: [{ id: "a", type: "value", config: { result: 1 } }] });
      const launch = await strut.app.request("/workflows/jobbed/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {}, job: "j-stale" }),
      });
      const { runId } = (await launch.json()) as { runId: string };
      await waitForSummary(store, "jobbed", runId);
      const deadline = Date.now() + 3000;
      while ((await (await strut.app.request("/runs/active")).json() as unknown[]).length && Date.now() < deadline) await sleep(10);
      // What a restart that cut the run off leaves: a log, no summary.
      await rm(join(dir, "workflows", "jobbed", "runs", runId, "run.json"));
      const job = (await (await strut.app.request("/jobs/j-stale")).json()) as {
        runs: Array<{ runId: string; status: string }>;
        threads: Array<{ turns: Array<{ runId: string; status: string }> }>;
      };
      assert.equal(job.runs.find((r) => r.runId === runId)?.status, "stale");
      assert.equal(job.threads.flatMap((t) => t.turns).find((t) => t.runId === runId)?.status, "stale");
    } finally {
      await cleanup();
    }
  });

  it("GET /runs/active lists live runs across workflows, then drops them once settled", async () => {
    const gate = createGateStep();
    const { strut, workspace, store, cleanup } = await makeServer({ gate: gate.stepDef });
    type Active = { workflow: string; runId: string; state: string; parentRunId?: string };
    const active = async () => (await (await strut.app.request("/runs/active")).json()) as Active[];
    try {
      await workspace.publishWorkflowByContent(
        "livewf",
        ["name: livewf", "steps:", "  - id: a", "    type: gate", "    config: { name: a }"].join("\n"),
      );
      assert.deepEqual(await active(), []);

      const launch = await strut.app.request("/workflows/livewf/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      const { runId } = (await launch.json()) as { runId: string };
      await gate.waitForStart("a");
      assert.deepEqual(await active(), [{ workflow: "livewf", runId, state: "running" }]);

      gate.release("a");
      assert.equal((await waitForSummary(store, "livewf", runId)).status, "success");
      const deadline = Date.now() + 3000;
      while ((await active()).length && Date.now() < deadline) await sleep(10);
      assert.deepEqual(await active(), []);
    } finally {
      await cleanup();
    }
  });

  it("POST resume durably resumes a failed run (replay + retry) and enforces the hash guard", async () => {
    const counter = createCounterStep();
    const flakey = createFlakeyStep(1);
    const { strut, workspace, store, dir, cleanup } = await makeServer({
      counter: counter.stepDef,
      flakey: flakey.stepDef,
    });
    try {
      await workspace.publishWorkflowByContent(
        "resumable",
        [
          "name: resumable",
          "steps:",
          "  - id: one",
          "    type: counter",
          "  - id: two",
          "    type: flakey",
        ].join("\n"),
      );

      const launch = await strut.app.request("/workflows/resumable/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      const { runId } = (await launch.json()) as { runId: string };
      const failed = await waitForSummary(store, "resumable", runId);
      assert.equal(failed.status, "error");
      assert.equal(counter.calls(), 1);

      // A successful run refuses resume without `from` — but first, resume the failed one.
      const resume = await strut.app.request(`/workflows/resumable/runs/${runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(resume.status, 202);

      const deadline = Date.now() + 3000;
      let summary = failed;
      while (summary.status !== "success") {
        if (Date.now() > deadline) throw new Error("resume never succeeded");
        await sleep(10);
        // No summary while the resume runs: the failed one was cleared.
        summary = (await store.getRunSummary("resumable", runId)) ?? summary;
      }
      assert.equal(counter.calls(), 1); // `one` replayed, not re-run
      assert.equal(flakey.attempts(), 2); // `two` re-executed and succeeded

      // Now refuse resuming the (successful) run without `from`.
      const refuse = await strut.app.request(`/workflows/resumable/runs/${runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(refuse.status, 400);

      // Hash guard: publish a CHANGED active version. The run's recorded hash
      // still matches the stored v1, so resume runs against v1 — the run
      // must not dead-end on "content changed" just because the active
      // version moved on.
      const v1 = (await workspace.getWorkflowMetadata("resumable"))!.active;
      await workspace.publishWorkflowByContent(
        "resumable",
        [
          "name: resumable",
          "steps:",
          "  - id: one",
          "    type: counter",
          "  - id: two",
          "    type: flakey",
          "  - id: three",
          "    type: value",
          "    config: { result: changed }",
        ].join("\n"),
      );
      const pinned = await strut.app.request(`/workflows/resumable/runs/${runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "resumable/two" }),
      });
      assert.equal(pinned.status, 202);
      assert.equal(((await pinned.json()) as { version?: string }).version, v1);
      await waitForLog(store, "resumable", runId, (evts) =>
        evts.filter((e) => e.type === "run.resumed").length === 2 && evts[evts.length - 1]!.type === "run.end");
      assert.equal(flakey.attempts(), 3);
      const evts = await store.getRunEvents("resumable", runId);
      // v1's DAG: no `three` step ran, and the run completed again.
      assert.ok(!evts.some((e) => e.path === "resumable/three"));
      assert.equal(evts[evts.length - 1]!.type, "run.end");

      // No stored version matches the recorded hash → refused without force.
      const file = join(dir, "workflows", "resumable", "runs", runId, "events.jsonl");
      const raw = await readFile(file, "utf-8");
      // Every hash the log records: each durable resume records the version
      // it ran on (§5.4), and the newest one is what a resume reads.
      await writeFile(file, raw.replace(/"workflowHash":"[^"]+"/g, '"workflowHash":"deadbeef"'), "utf-8");
      const mismatch = await strut.app.request(`/workflows/resumable/runs/${runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "resumable/two" }),
      });
      assert.equal(mismatch.status, 409);
      const beforeForced = (await store.getRunSummary("resumable", runId))!.finishedAt;
      const forced = await strut.app.request(`/workflows/resumable/runs/${runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "resumable/two", force: true }),
      });
      assert.equal(forced.status, 202);
      await waitForRefinalize(store, "resumable", runId, beforeForced);
      assert.equal(flakey.attempts(), 4);
    } finally {
      await cleanup();
    }
  });

  it("POST resume { version } moves a failed run onto the fixed version: what changed re-runs, the rest replays", async () => {
    const one = createCounterStep();
    let sideCalls = 0;
    let afterCalls = 0;
    const side = defineStep({ type: "side", input: z.any(), output: z.any(), async run() { return ++sideCalls; } });
    const after = defineStep({ type: "after", input: z.any(), output: z.any(), async run() { return ++afterCalls; } });
    const check = defineStep({
      type: "check",
      input: z.object({ broken: z.boolean() }),
      output: z.any(),
      async run({ broken }) {
        if (broken) throw new Error("the bug");
        return "fixed";
      },
    });
    const { strut, workspace, store, cleanup } = await makeServer({ counter: one.stepDef, side, after, check });
    const yaml = (broken: boolean) =>
      [
        "name: healing",
        "steps:",
        "  - id: one",
        "    type: counter",
        "  - id: side",
        "    type: side",
        "    depends: []",
        "  - id: two",
        "    type: check",
        `    config: { broken: ${broken} }`,
        "    depends: [one]",
        "  - id: three",
        "    type: after",
        "    depends: [two]",
      ].join("\n");
    const resume = (runId: string, body: Record<string, unknown>) =>
      strut.app.request(`/workflows/healing/runs/${runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    try {
      await workspace.publishWorkflowByContent("healing", yaml(true));
      const v1 = (await workspace.getWorkflowMetadata("healing"))!.active;
      const launch = await strut.app.request("/workflows/healing/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      const { runId } = (await launch.json()) as { runId: string };
      const failed = await waitForSummary(store, "healing", runId);
      assert.equal(failed.status, "error");

      // The fix lands as v2. A resume that names no version still goes back
      // to v1, the version the run executed — and fails the same way.
      await workspace.publishWorkflowByContent("healing", yaml(false));
      const v2 = (await workspace.getWorkflowMetadata("healing"))!.active;
      assert.notEqual(v1, v2);
      const same = await resume(runId, {});
      assert.equal(((await same.json()) as { version?: string }).version, v1);
      const again = await waitForRefinalize(store, "healing", runId, failed.finishedAt);
      assert.equal(again.status, "error");

      // Onto the active version: `two` changed, so it and `three` run; `one`
      // and `side` replay.
      assert.equal((await resume(runId, { version: "nope" })).status, 404);
      const moved = await resume(runId, { version: "active" });
      assert.equal(moved.status, 202);
      assert.deepEqual(await moved.json(), { ok: true, runId, resumed: "journal", replaying: 2, version: v2, changed: ["two"] });
      const healed = await waitForRefinalize(store, "healing", runId, again.finishedAt);
      assert.equal(healed.status, "success");
      assert.equal(one.calls(), 1);
      assert.equal(sideCalls, 1);
      assert.equal(afterCalls, 1);
      const v2Hash = await workspace.getWorkflowHash("healing", v2);
      assert.equal(healed.workflowHash, v2Hash);
      const events = await store.getRunEvents("healing", runId);
      const resumed = events.filter((e) => e.type === "run.resumed");
      assert.deepEqual(resumed[resumed.length - 1]!.changed, ["two"]);
      // A later resume reads the version the run moved onto.
      assert.equal(readRunStart(events)!.workflowHash, v2Hash);
    } finally {
      await cleanup();
    }
  });

  it("POST resume heals a torn log (crash mid-append) and the resumed log stays readable", async () => {
    const counter = createCounterStep();
    const flakey = createFlakeyStep(1);
    const { strut, workspace, store, dir, cleanup } = await makeServer({
      counter: counter.stepDef,
      flakey: flakey.stepDef,
    });
    try {
      await workspace.publishWorkflowByContent(
        "torn",
        ["name: torn", "steps:", "  - id: one", "    type: counter", "  - id: two", "    type: flakey"].join("\n"),
      );
      const launch = await strut.app.request("/workflows/torn/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      const { runId } = (await launch.json()) as { runId: string };
      assert.equal((await waitForSummary(store, "torn", runId)).status, "error");

      // Make it look like the process died mid-append: no run.json, torn tail.
      const runDir = join(dir, "workflows", "torn", "runs", runId);
      await rm(join(runDir, "run.json"));
      await appendFile(join(runDir, "events.jsonl"), '{"ts":"t","runId":"' + runId + '","path":"torn/two","type":"step.end","output":{"partial', "utf-8");

      const resume = await strut.app.request(`/workflows/torn/runs/${runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(resume.status, 202);
      const summary = await waitForSummary(store, "torn", runId);
      assert.equal(summary.status, "success");
      assert.equal(counter.calls(), 1);

      const types = (await store.getRunEvents("torn", runId)).map((e) => e.type);
      assert.ok(types.includes("run.resumed"), `run.resumed survived: ${types.join(",")}`);
      assert.ok(types.includes("step.replayed"));
      assert.equal(types[types.length - 1], "run.end");
      // No partial-JSON garbage left in the log.
      const raw = await readFile(join(runDir, "events.jsonl"), "utf-8");
      for (const line of raw.split("\n").filter(Boolean)) JSON.parse(line);
    } finally {
      await cleanup();
    }
  });

  it("POST cancel appends a run.cancelling marker before the run finalizes", async () => {
    const gate = createGateStep();
    const { strut, workspace, store, cleanup } = await makeServer({ gate: gate.stepDef });
    try {
      await workspace.publishWorkflowByContent(
        "markme",
        [
          "name: markme",
          "steps:",
          "  - id: a",
          "    type: gate",
          "    config: { name: a }",
          "  - id: b",
          "    type: gate",
          "    config: { name: b }",
        ].join("\n"),
      );
      const launch = await strut.app.request("/workflows/markme/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      const { runId } = (await launch.json()) as { runId: string };
      await gate.waitForStart("a");
      const res = await strut.app.request(`/workflows/markme/runs/${runId}/cancel`, { method: "POST" });
      assert.equal(res.status, 202);
      const types = (await store.getRunEvents("markme", runId)).map((e) => e.type);
      assert.ok(types.includes("run.cancelling"));
      assert.ok(!types.includes("run.cancelled")); // still parked in the gate
      gate.release("a");
      const summary = await waitForSummary(store, "markme", runId);
      assert.equal(summary.status, "cancelled");
    } finally {
      await cleanup();
    }
  });

  describe("boot-time auto-resume", () => {
    const WF = ["name: boot", "steps:", "  - id: one", "    type: counter", "  - id: two", "    type: flakey"].join("\n");

    /** Fabricate the log a crash leaves behind: run.start (+hash), step one
     *  done, step two started, no run.json. */
    async function writeCutOffLog(
      workspace: WorkspaceManager,
      store: RunStore,
      runId: string,
      extra: {
        ts?: string;
        parentRunId?: string;
        markers?: RunEvent["type"][];
        /** Pause + unpause pairs of the live run (the unpause marked `live`). */
        unpauses?: number;
        /** Boot resumes after a clean stop (`run.resumed { planned }`). */
        plannedResumes?: number;
        terminal?: RunEvent["type"];
        attachments?: RunEvent["attachments"];
        pad?: number;
        /** More of what `run.start` recorded. */
        start?: Partial<RunEvent>;
      } = {},
    ) {
      const ts = extra.ts ?? new Date().toISOString();
      const ev = (type: RunEvent["type"], path: string, more: Partial<RunEvent> = {}) =>
        ({ ts, runId, path, type, ...more }) as RunEvent;
      const workflowHash = (await workspace.getWorkflowHash("boot")) ?? undefined;
      await store.append(
        "boot",
        runId,
        ev("run.start", "boot", {
          input: {},
          workflowHash,
          ...(extra.parentRunId ? { parentRunId: extra.parentRunId } : {}),
          ...(extra.attachments ? { attachments: extra.attachments } : {}),
          ...extra.start,
        }),
      );
      // `pad`: a step output of that many bytes, for a log over a size cap.
      await store.append("boot", runId, ev("step.end", "boot/one", { stepType: "counter", output: extra.pad ? "x".repeat(extra.pad) : 1 }));
      for (const m of extra.markers ?? []) await store.append("boot", runId, ev(m, "boot"));
      for (let i = 0; i < (extra.unpauses ?? 0); i++) {
        await store.append("boot", runId, ev("run.paused", "boot"));
        await store.append("boot", runId, ev("run.resumed", "boot", { live: true }));
      }
      for (let i = 0; i < (extra.plannedResumes ?? 0); i++) await store.append("boot", runId, ev("run.resumed", "boot", { planned: true }));
      await store.append("boot", runId, ev("step.start", "boot/two", { stepType: "flakey" }));
      if (extra.terminal) await store.append("boot", runId, ev(extra.terminal, "boot", { output: { done: true } }));
    }

    async function bootServer() {
      const counter = createCounterStep();
      const flakey = createFlakeyStep(0);
      const made = await makeServer({ counter: counter.stepDef, flakey: flakey.stepDef });
      await made.workspace.publishWorkflowByContent("boot", WF);
      return { ...made, counter, flakey };
    }

    it("resumes the newest cut-off root run: replays `one`, re-runs `two`, finalizes", async () => {
      const { strut, workspace, store, counter, flakey, cleanup } = await bootServer();
      try {
        await writeCutOffLog(workspace, store, "1000");
        const report = await strut.autoResumeStaleRuns();
        assert.deepEqual(report.map((r) => [r.runId, r.action]), [["1000", "resumed"]]);
        const summary = await waitForSummary(store, "boot", "1000");
        assert.equal(summary.status, "success");
        assert.equal(counter.calls(), 0); // replayed
        assert.equal(flakey.attempts(), 1); // re-executed
        const types = (await store.getRunEvents("boot", "1000")).map((e) => e.type);
        assert.ok(types.includes("run.resumed"));
        // Idempotent: a second scan finds the summary and does nothing.
        assert.deepEqual(await strut.autoResumeStaleRuns(), []);
      } finally {
        await cleanup();
      }
    });

    it("a cut-off run whose log is over the resume cap is skipped by its size, never read; POST …/resume answers 413", async () => {
      const counter = createCounterStep();
      const flakey = createFlakeyStep(0);
      const { strut, workspace, store, cleanup } = await makeServer(
        { counter: counter.stepDef, flakey: flakey.stepDef },
        undefined,
        { resumeMaxLogBytes: 2048 },
      );
      try {
        await workspace.publishWorkflowByContent("boot", WF);
        await writeCutOffLog(workspace, store, "1000", { pad: 4000 });
        const size = await store.logSize("boot", "1000");
        assert.ok(size > 2048, `the padded log is ${size} bytes`);

        const report = await strut.autoResumeStaleRuns();
        assert.deepEqual(report.map((r) => [r.runId, r.action]), [["1000", "skipped"]]);
        const reason = report[0]!.reason;
        assert.match(reason, /^run log is .* over the 2\.0 KB \(2048 bytes\) resume cap \(STRUT_RESUME_MAX_LOG_BYTES\) — not loaded$/);
        assert.ok(reason.includes(`(${size} bytes)`), `names the log's size: ${reason}`);

        const res = await strut.app.request(`/workflows/boot/runs/1000/resume`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        assert.equal(res.status, 413);
        assert.deepEqual(await res.json(), { error: reason });

        // Nothing was loaded or launched: no run.resumed, no summary, no step re-run.
        assert.ok(!(await store.getRunEvents("boot", "1000")).some((e) => e.type === "run.resumed"));
        assert.equal(await store.getRunSummary("boot", "1000"), null);
        assert.equal(flakey.attempts(), 0);

        // A newer cut-off run under the cap resumes as before.
        await writeCutOffLog(workspace, store, "2000");
        const again = await strut.autoResumeStaleRuns();
        assert.deepEqual(again.map((r) => [r.runId, r.action]), [["2000", "resumed"]]);
        assert.equal((await waitForSummary(store, "boot", "2000")).status, "success");
        assert.equal(flakey.attempts(), 1);
      } finally {
        await cleanup();
      }
    });

    it("only the newest run counts: an older cut-off run behind a finished one is left alone", async () => {
      const { strut, workspace, store, flakey, cleanup } = await bootServer();
      try {
        await writeCutOffLog(workspace, store, "1000");
        // A newer, completed run.
        const launch = await strut.app.request("/workflows/boot/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: {} }),
        });
        const { runId } = (await launch.json()) as { runId: string };
        await waitForSummary(store, "boot", runId);
        const before = flakey.attempts();
        assert.deepEqual(await strut.autoResumeStaleRuns(), []);
        assert.equal(flakey.attempts(), before);
        assert.equal(await store.getRunSummary("boot", "1000"), null);
      } finally {
        await cleanup();
      }
    });

    it("skips nested runs (parentRunId) — the parent relaunches them", async () => {
      const { strut, workspace, store, flakey, cleanup } = await bootServer();
      try {
        await writeCutOffLog(workspace, store, "2000", { parentRunId: "some-parent" });
        await writeCutOffLog(workspace, store, "1000"); // older ROOT run — still resumed
        const report = await strut.autoResumeStaleRuns();
        assert.deepEqual(report.map((r) => [r.runId, r.action]), [["1000", "resumed"]]);
        await waitForSummary(store, "boot", "1000");
        assert.equal(flakey.attempts(), 1);
        assert.equal(await store.getRunSummary("boot", "2000"), null);
      } finally {
        await cleanup();
      }
    });

    it("finalizes a run that was cancelling when the process died, instead of resuming it", async () => {
      const { strut, workspace, store, flakey, cleanup } = await bootServer();
      try {
        await writeCutOffLog(workspace, store, "1000", { markers: ["run.cancelling"] });
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "finalized");
        const summary = await store.getRunSummary("boot", "1000");
        assert.equal(summary?.status, "cancelled");
        assert.equal(flakey.attempts(), 0);
        const types = (await store.getRunEvents("boot", "1000")).map((e) => e.type);
        assert.equal(types[types.length - 1], "run.cancelled");
      } finally {
        await cleanup();
      }
    });

    it("leaves a paused run parked", async () => {
      const { strut, workspace, store, flakey, cleanup } = await bootServer();
      try {
        await writeCutOffLog(workspace, store, "1000", { markers: ["run.paused"] });
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "skipped");
        assert.match(report[0]!.reason, /paused/);
        assert.equal(flakey.attempts(), 0);
        assert.equal(await store.getRunSummary("boot", "1000"), null);
      } finally {
        await cleanup();
      }
    });

    it("a pause that was later resumed does not count as parked", async () => {
      const { strut, workspace, store, cleanup } = await bootServer();
      try {
        await writeCutOffLog(workspace, store, "1000", { markers: ["run.paused", "run.resumed"] });
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "resumed");
        await waitForSummary(store, "boot", "1000");
      } finally {
        await cleanup();
      }
    });

    it("writes the missing summary when the log already ended in run.end", async () => {
      const { strut, workspace, store, flakey, cleanup } = await bootServer();
      try {
        await writeCutOffLog(workspace, store, "1000", { terminal: "run.end" });
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "finalized");
        const summary = await store.getRunSummary("boot", "1000");
        assert.equal(summary?.status, "success");
        assert.deepEqual(summary?.output, { done: true });
        assert.equal(flakey.attempts(), 0);
      } finally {
        await cleanup();
      }
    });

    it("skips a run older than the age cap", async () => {
      const { strut, workspace, store, flakey, cleanup } = await bootServer();
      try {
        const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3_600_000).toISOString();
        await writeCutOffLog(workspace, store, "1000", { ts: eightDaysAgo });
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "skipped");
        assert.match(report[0]!.reason, /age cap/);
        assert.equal(flakey.attempts(), 0);
        // A wider cap resumes it.
        const again = await strut.autoResumeStaleRuns({ maxAgeMs: 30 * 24 * 3_600_000 });
        assert.equal(again[0]!.action, "resumed");
        await waitForSummary(store, "boot", "1000");
      } finally {
        await cleanup();
      }
    });

    it("gives up after maxResumes prior resumes (crash-loop guard)", async () => {
      const { strut, workspace, store, flakey, cleanup } = await bootServer();
      try {
        await writeCutOffLog(workspace, store, "1000", {
          markers: ["run.resumed", "run.resumed", "run.resumed", "run.resumed", "run.resumed"],
        });
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "skipped");
        assert.match(report[0]!.reason, /resumed 5 times/);
        assert.equal(flakey.attempts(), 0);
        // Four prior resumes is still under the cap.
        await writeCutOffLog(workspace, store, "3000", {
          markers: ["run.resumed", "run.resumed", "run.resumed", "run.resumed"],
        });
        const again = await strut.autoResumeStaleRuns();
        assert.deepEqual(again.map((r) => [r.runId, r.action]), [["3000", "resumed"]]);
        await waitForSummary(store, "boot", "3000");
      } finally {
        await cleanup();
      }
    });

    it("does not count resumes after a clean stop, and marks its own `planned` when the last stop was clean", async () => {
      const { strut, workspace, store, flakey, cleanup } = await bootServer();
      try {
        // Five planned restarts (updates, backups) and four crashes: under the cap.
        await writeCutOffLog(workspace, store, "1000", {
          markers: ["run.resumed", "run.resumed", "run.resumed", "run.resumed"],
          plannedResumes: 5,
        });
        const report = await strut.autoResumeStaleRuns({ planned: true });
        assert.deepEqual(report.map((r) => [r.runId, r.action]), [["1000", "resumed"]]);
        assert.match(report[0]!.reason, /after a clean stop/);
        await waitForSummary(store, "boot", "1000");
        assert.equal(flakey.attempts(), 1);
        const resumed = (await store.getRunEvents("boot", "1000")).filter((e) => e.type === "run.resumed");
        assert.equal(resumed.length, 10);
        assert.equal(resumed.at(-1)!.planned, true);
      } finally {
        await cleanup();
      }
    });

    it("markCleanStop leaves stopped.json, which the next process takes as it is made: its boot resumes as planned, the one after a crash does not", async () => {
      const dir = join(tmpdir(), `strut-test-${randomUUID()}`);
      await mkdir(dir, { recursive: true });
      const workspace = new WorkspaceManager(dir);
      await workspace.publishWorkflowByContent("boot", WF);
      const store = new FileRunStore(dir);
      const boot = (autoResume: false | { delayMs: number }) =>
        createStrut({
          workspace,
          dataDir: dir,
          store,
          registry: { value: valueStep, counter: createCounterStep().stepDef, flakey: createFlakeyStep(0).stepDef } as StepRegistry,
          serveUi: false,
          enableChat: false,
          autoResume,
        });
      const resumes = async (runId: string) =>
        (await store.getRunEvents("boot", runId)).filter((e) => e.type === "run.resumed").map((e) => e.planned ?? false);
      try {
        const first = await boot(false);
        first.markCleanStop();
        await first.close();
        assert.ok(existsSync(join(dir, "stopped.json")));

        await writeCutOffLog(workspace, store, "1000");
        const second = await boot({ delayMs: 0 });
        assert.equal(existsSync(join(dir, "stopped.json")), false, "taken as the process is made");
        await waitForSummary(store, "boot", "1000");
        assert.deepEqual(await resumes("1000"), [true]);
        // This one dies without a clean stop: a crash.
        await second.close();

        await writeCutOffLog(workspace, store, "2000");
        const third = await boot({ delayMs: 0 });
        await waitForSummary(store, "boot", "2000");
        assert.deepEqual(await resumes("2000"), [false]);
        await third.close();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("refuses (never forces) when no stored version matches the recorded hash", async () => {
      const { strut, workspace, store, flakey, cleanup, dir } = await bootServer();
      try {
        await writeCutOffLog(workspace, store, "1000");
        const file = join(dir, "workflows", "boot", "runs", "1000", "events.jsonl");
        const raw = await readFile(file, "utf-8");
        await writeFile(file, raw.replace(/"workflowHash":"[^"]+"/g, '"workflowHash":"deadbeef"'), "utf-8");
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "skipped");
        assert.match(report[0]!.reason, /no stored version matches/);
        assert.equal(flakey.attempts(), 0);
      } finally {
        await cleanup();
      }
    });

    it("a cut-off run launched with a callback posts run.end when auto-resumed", async () => {
      const { strut, workspace, store, cleanup } = await bootServer();
      const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
      const host = createServer((req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          posts.push({ path: req.url!, body: JSON.parse(body) });
          res.writeHead(204).end();
        });
      });
      await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
      const url = `http://127.0.0.1:${(host.address() as { port: number }).port}/hook?token=s3cret`;
      try {
        await writeCutOffLog(workspace, store, "1000");
        await store.setRunCallback("boot", "1000", url);
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "resumed");
        assert.match(report[0]!.reason, /run\.end goes to http:\/\/127\.0\.0\.1:\d+$/);
        await waitForSummary(store, "boot", "1000");
        for (let i = 0; i < 200 && posts.length === 0; i++) await sleep(25);
        assert.equal(posts.length, 1);
        assert.equal(posts[0]!.path, "/hook?token=s3cret");
        assert.equal(posts[0]!.body["runId"], "1000");
        assert.equal(posts[0]!.body["status"], "success");
        const events = await store.getRunEvents("boot", "1000");
        assert.deepEqual(events.find((e) => e.type === "run.resumed")!.callback, { origin: new URL(url).origin });
        assert.ok(!JSON.stringify(events).includes("s3cret"));
      } finally {
        host.close();
        await cleanup();
      }
    });

    it("a cut-off run launched with the caller's MCP servers resumes with them, named by origin only", async () => {
      const { strut, workspace, store, cleanup } = await bootServer();
      try {
        await writeCutOffLog(workspace, store, "1000");
        await store.setRunMcp("boot", "1000", [{ name: "hive", url: "https://hive.test/mcp", token: "s3cret-token" }]);
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "resumed");
        await waitForSummary(store, "boot", "1000");
        const events = await store.getRunEvents("boot", "1000");
        assert.deepEqual(events.find((e) => e.type === "run.resumed")!.mcp, [{ name: "hive", origin: "https://hive.test" }]);
        assert.ok(!JSON.stringify(events).includes("s3cret"));
      } finally {
        await cleanup();
      }
    });

    it("a cut-off run launched with attachments resumes with them: its steps see the files run.start recorded", async () => {
      let seen: unknown;
      const spy = defineStep({
        type: "flakey",
        input: z.any(),
        output: z.any(),
        async run(_cfg, ctx) {
          seen = ctx.attachments;
          return 1;
        },
      });
      const made = await makeServer({ counter: createCounterStep().stepDef, flakey: spy });
      try {
        await made.workspace.publishWorkflowByContent("boot", WF);
        const attachments = [{ name: "shot.png", mediaType: "image/png", size: 3, path: "attachments/shot.png" }];
        await writeCutOffLog(made.workspace, made.store, "1000", { attachments });
        assert.deepEqual(readRunStart(await made.store.getRunEvents("boot", "1000"))!.attachments, attachments);
        const report = await made.strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "resumed");
        assert.equal((await waitForSummary(made.store, "boot", "1000")).status, "success");
        assert.deepEqual(seen, attachments);
      } finally {
        await made.cleanup();
      }
    });

    it("unpauses of a live run never count toward the crash-loop cap", async () => {
      const { strut, workspace, store, cleanup } = await bootServer();
      try {
        await writeCutOffLog(workspace, store, "1000", { unpauses: 6 });
        const report = await strut.autoResumeStaleRuns();
        assert.deepEqual(report.map((r) => [r.runId, r.action]), [["1000", "resumed"]]);
        await waitForSummary(store, "boot", "1000");
      } finally {
        await cleanup();
      }
    });

    it("with `since`, every root run the last death cut off comes back, not only the newest; an earlier death's are left alone", async () => {
      const { strut, workspace, store, cleanup } = await bootServer();
      try {
        // Run ids sort as text, newest first: 3000, <the launched run>, 1000, 0500.
        await writeCutOffLog(workspace, store, "0500", { ts: new Date(Date.now() - 2 * 3_600_000).toISOString() });
        await writeCutOffLog(workspace, store, "1000");
        const launch = await strut.app.request("/workflows/boot/run", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ input: {} }),
        });
        const { runId } = (await launch.json()) as { runId: string };
        await waitForSummary(store, "boot", runId); // a finished run between the two
        await writeCutOffLog(workspace, store, "3000");

        const report = await strut.autoResumeStaleRuns({ since: Date.now() - 3_600_000 });
        assert.deepEqual(report.map((r) => [r.runId, r.action]), [["3000", "resumed"], ["1000", "resumed"]]);
        assert.equal((await waitForSummary(store, "boot", "3000")).status, "success");
        assert.equal((await waitForSummary(store, "boot", "1000")).status, "success");
        assert.equal(await store.getRunSummary("boot", "0500"), null);
        assert.ok(!(await store.getRunEvents("boot", "0500")).some((e) => e.type === "run.resumed"));
      } finally {
        await cleanup();
      }
    });

    it("with `since`, a run whose log nothing wrote since is passed over unread — summary and log alike", async () => {
      const { strut, workspace, store, dir, cleanup } = await bootServer();
      try {
        const old = new Date(Date.now() - 2 * 3_600_000);
        // An earlier death's run and one that finished long ago, as a busy
        // workspace holds thousands of: their logs last written 2 h back.
        await writeCutOffLog(workspace, store, "0500", { ts: old.toISOString() });
        await writeCutOffLog(workspace, store, "0800", { ts: old.toISOString(), terminal: "run.end" });
        await store.finalize("boot", "0800", { runId: "0800", workflow: "boot", startedAt: old.toISOString(), finishedAt: old.toISOString(), durationMs: 1, status: "success", input: {} });
        for (const id of ["0500", "0800"]) {
          const log = join(dir, "workflows", "boot", "runs", id, "events.jsonl");
          await utimes(log, old, old);
          assert.ok((await store.logWrittenAt("boot", id))! < Date.now() - 3_600_000);
        }
        await writeCutOffLog(workspace, store, "1000");
        const read: string[] = [];
        const getRunSummary = store.getRunSummary.bind(store);
        const getRunEvents = store.getRunEvents.bind(store);
        store.getRunSummary = async (wf, id) => (read.push(`summary ${id}`), getRunSummary(wf, id));
        store.getRunEvents = async (wf, id) => (read.push(`events ${id}`), getRunEvents(wf, id));

        const report = await strut.autoResumeStaleRuns({ since: Date.now() - 3_600_000 });
        assert.deepEqual(report.map((r) => [r.runId, r.action]), [["1000", "resumed"]]);
        assert.deepEqual(read.filter((r) => !r.endsWith(" 1000")), [], "the runs nothing touched since `since` are never read");
        assert.equal((await waitForSummary(store, "boot", "1000")).status, "success");
        assert.equal(await getRunSummary("boot", "0500"), null);
      } finally {
        await cleanup();
      }
    });

    it("the boot scan reads when the previous process started from boot.json, then records this one's start", async () => {
      const dir = join(tmpdir(), `strut-test-${randomUUID()}`);
      await mkdir(dir, { recursive: true });
      const workspace = new WorkspaceManager(dir);
      await workspace.publishWorkflowByContent("boot", WF);
      const store = new FileRunStore(dir);
      await writeCutOffLog(workspace, store, "0500", { ts: new Date(Date.now() - 2 * 3_600_000).toISOString() });
      await writeCutOffLog(workspace, store, "1000");
      await writeCutOffLog(workspace, store, "3000");
      await writeFile(join(dir, "boot.json"), JSON.stringify({ startedAt: new Date(Date.now() - 3_600_000).toISOString() }));
      const before = Date.now();
      await createStrut({
        workspace,
        dataDir: dir,
        store,
        registry: { value: valueStep, counter: createCounterStep().stepDef, flakey: createFlakeyStep(0).stepDef } as StepRegistry,
        serveUi: false,
        enableChat: false,
        autoResume: { delayMs: 0 },
      });
      try {
        assert.equal((await waitForSummary(store, "boot", "3000")).status, "success");
        assert.equal((await waitForSummary(store, "boot", "1000")).status, "success");
        assert.equal(await store.getRunSummary("boot", "0500"), null);
        const deadline = Date.now() + 3000;
        let startedAt = NaN;
        while (!(startedAt >= before) && Date.now() < deadline) {
          await sleep(10);
          startedAt = Date.parse((JSON.parse(await readFile(join(dir, "boot.json"), "utf-8")) as { startedAt: string }).startedAt);
        }
        assert.ok(startedAt >= before, "this boot's start is recorded for the next one");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("a run whose log already ended posts its run.end once boot writes the summary", async () => {
      const { strut, workspace, store, cleanup } = await bootServer();
      const posts: Array<Record<string, unknown>> = [];
      const host = createServer((req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          posts.push(JSON.parse(body));
          res.writeHead(204).end();
        });
      });
      await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
      const url = `http://127.0.0.1:${(host.address() as { port: number }).port}/hook?token=s3cret`;
      try {
        await writeCutOffLog(workspace, store, "1000", { terminal: "run.end", start: { job: "j1" } });
        await store.setRunCallback("boot", "1000", url);
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "finalized");
        assert.match(report[0]!.reason, /run\.end goes to http:\/\/127\.0\.0\.1:\d+$/);
        for (let i = 0; i < 200 && posts.length === 0; i++) await sleep(25);
        assert.equal(posts.length, 1);
        assert.equal(posts[0]!["runId"], "1000");
        assert.equal(posts[0]!["status"], "success");
        assert.deepEqual(posts[0]!["output"], { done: true });
        assert.equal(posts[0]!["job"], "j1");
        // The summary carries what run.start stamped, as the runner's does.
        assert.equal((await store.getRunSummary("boot", "1000"))?.job, "j1");
      } finally {
        host.close();
        await cleanup();
      }
    });

    it("a resumed run keeps the app it ran for and the turn that started it", async () => {
      const { strut, workspace, store, cleanup } = await bootServer();
      const posts: Array<Record<string, unknown>> = [];
      const host = createServer((req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          posts.push(JSON.parse(body));
          res.writeHead(204).end();
        });
      });
      await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
      const url = `http://127.0.0.1:${(host.address() as { port: number }).port}/hook`;
      const startedBy = { workflow: "orchestrator", runId: "42", session: "s1" };
      try {
        await writeCutOffLog(workspace, store, "1000", {
          start: { origin: "app", app: { name: "bench", version: "v1" }, startedBy },
        });
        await store.setRunCallback("boot", "1000", url);
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "resumed");
        const summary = await waitForSummary(store, "boot", "1000");
        assert.deepEqual(summary.app, { name: "bench", version: "v1" });
        assert.equal(summary.origin, "app");
        for (let i = 0; i < 200 && posts.length === 0; i++) await sleep(25);
        assert.deepEqual(posts[0]!["startedBy"], startedBy);
      } finally {
        host.close();
        await cleanup();
      }
    });

    it("a resumed run a page's call started keeps the app, with no origin of its own (meta/run-workflow)", async () => {
      const { strut, workspace, store, cleanup } = await bootServer();
      try {
        const app = { name: "strut/jamie", version: "v1", firstParty: true as const, admin: true as const };
        await writeCutOffLog(workspace, store, "1000", { start: { app } });
        const report = await strut.autoResumeStaleRuns();
        assert.equal(report[0]!.action, "resumed");
        const summary = await waitForSummary(store, "boot", "1000");
        assert.deepEqual(summary.app, app, "still held where the page's call was");
        assert.equal(summary.origin, undefined);
      } finally {
        await cleanup();
      }
    });

    it("is on by default whenever the run store outlives the process, whatever the workspace kind", async () => {
      // The lab host: a GRAPH workspace (stood in for by a pathless one) with
      // an explicit FileRunStore. The gate is the run store, not the
      // workspace — gating on the workspace's kind left every graph-backed
      // swarm without auto-resume. A MemoryRunStore cannot hold a cut-off
      // run, so that one stays off.
      const dir = join(tmpdir(), `strut-test-${randomUUID()}`);
      await mkdir(dir, { recursive: true });
      const fileWs = new WorkspaceManager(dir);
      await fileWs.publishWorkflowByContent("boot", WF);
      const fileStore = new FileRunStore(dir);
      const memStore = new MemoryRunStore();
      await writeCutOffLog(fileWs, fileStore, "1000");
      await writeCutOffLog(fileWs, memStore, "1000");
      const boot = (store: RunStore) => {
        const counter = createCounterStep();
        const flakey = createFlakeyStep(0);
        return createStrut({
          workspace: pathlessWorkspace(fileWs),
          dataDir: dir,
          store,
          registry: { value: valueStep, counter: counter.stepDef, flakey: flakey.stepDef } as StepRegistry,
          serveUi: false,
          enableChat: false,
          // `autoResume` deliberately unset: the DEFAULT is under test.
        });
      };
      await Promise.all([boot(fileStore), boot(memStore)]);
      try {
        // The scan runs 3 s after construction.
        const summary = await waitForSummary(fileStore, "boot", "1000", 8000);
        assert.equal(summary.status, "success");
        assert.ok((await fileStore.getRunEvents("boot", "1000")).some((e) => e.type === "run.resumed"));
        assert.ok(!(await memStore.getRunSummary("boot", "1000")), "a memory store's cut-off run is left alone");
        assert.ok(!(await memStore.getRunEvents("boot", "1000")).some((e) => e.type === "run.resumed"));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it("POST resume with `from` re-runs a completed run from a chosen step", async () => {
    const counter = createCounterStep();
    const tally = createCounterStep();
    const { strut, workspace, store, cleanup } = await makeServer({
      counter: counter.stepDef,
      tally: tally.stepDef,
    });
    try {
      await workspace.publishWorkflowByContent(
        "regrade",
        [
          "name: regrade",
          "steps:",
          "  - id: memo",
          "    type: counter",
          "  - id: grade",
          "    type: tally",
        ].join("\n"),
      );

      const launch = await strut.app.request("/workflows/regrade/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      const { runId } = (await launch.json()) as { runId: string };
      const first = await waitForSummary(store, "regrade", runId);
      assert.equal(first.status, "success");

      // "re-grade from grade onward" — costs the grade, not the memo.
      const resume = await strut.app.request(`/workflows/regrade/runs/${runId}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ from: "regrade/grade" }),
      });
      assert.equal(resume.status, 202);

      await waitForRefinalize(store, "regrade", runId, first.finishedAt);
      assert.equal(tally.calls(), 2);
      assert.equal(counter.calls(), 1); // memo replayed
      const evts = await store.getRunEvents("regrade", runId);
      assert.ok(evts.some((e) => e.type === "step.replayed" && e.path === "regrade/memo"));
    } finally {
      await cleanup();
    }
  });
});
