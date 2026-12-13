// A PACKAGE ANSWERS THE `human` STEP (src/human-provider.ts): its
// `provides.human` in strut.yaml, the ask handed to its own step, the run
// parked on `human:<package>:<id>`, the package's wake, and what strut asks
// it after a park, at boot and at a cancel. A task type the package does
// not hold is still strut's task store's.

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

import { buildRegistryTools } from "./agent-tools.js";
import type { RunSummary } from "./core.js";
import { createStrut, type Strut } from "./createStrut.js";
import { boxHumanProvider, firstAsk, humanProviderProblems, humanTarget, humanTargetOf } from "./human-provider.js";
import { readPackage } from "./packages/format.js";
import type { InstalledPackage } from "./packages/installed.js";
import { runSingleStep } from "./run-step.js";
import { WorkspaceManager } from "./workspace.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The test package's asks: where a real package keeps nodes, this one
 *  keeps a list in the process, one per server (by its data directory), so
 *  a second server on the same directory finds what the first left. */
interface Ask {
  id: string;
  status: string;
  task: string;
  show?: unknown;
  workflow: string;
  runId: string;
  path: string;
}
interface Store {
  asks: Ask[];
  calls: Array<Record<string, unknown>>;
}
const STORES = ((globalThis as { __acmePeople?: Record<string, Store> }).__acmePeople ??= {});
const STORE = `
const load = (ctx) => ((globalThis.__acmePeople ??= {})[ctx.services.dataDir] ??= { asks: [], calls: [] });
const save = () => {};
`;
const step = (type: string, input: string, body: string) =>
  `import { z, defineStep } from "strut";${STORE}
export default defineStep({ type: ${JSON.stringify(type)}, input: ${input}, output: z.any(), async run(cfg, ctx) {${body}} });
`;
/** Holds the task types `match` (asked, then answered) and `late` (always
 *  expired); any other is not its own. */
const ASK = step(
  "acme/people/ask",
  "z.object({ task: z.string(), workflow: z.string(), runId: z.string(), path: z.string() }).passthrough()",
  `
    if (cfg.task === "late") throw new Error("task_expired: nobody answered in time");
    if (cfg.task !== "match") return { status: "none" };
    const s = await load(ctx);
    s.calls.push({ step: "ask", package: ctx.package ?? null, actor: ctx.actor ?? null });
    let a = s.asks.find((x) => x.workflow === cfg.workflow && x.runId === cfg.runId && x.path === cfg.path);
    if (!a) { a = { id: "ask-" + (s.asks.length + 1), status: "open", ...cfg }; s.asks.push(a); }
    await save(ctx, s);
    return a.status === "settled" ? { status: "settled", output: { answer: a.answer, by: a.by, task: a.id } } : { status: "open", id: a.id };
  `,
);
const SETTLED = step("acme/people/settled", "z.object({ id: z.string() })", `
    const s = await load(ctx);
    s.calls.push({ step: "settled", id: cfg.id });
    await save(ctx, s);
    return { settled: s.asks.some((a) => a.id === cfg.id && a.status !== "open") };
  `);
const CANCEL = step("acme/people/cancel", "z.object({ id: z.string(), workflow: z.string(), runId: z.string() })", `
    const s = await load(ctx);
    const a = s.asks.find((x) => x.id === cfg.id);
    if (a && a.status === "open") a.status = "cancelled";
    s.calls.push({ step: "cancel", ...cfg });
    await save(ctx, s);
    return {};
  `);
/** The package's own way in for an answer: a worker's submit, in short. */
const ANSWER = step("acme/people/answer", "z.object({ id: z.string(), answer: z.any(), by: z.string() })", `
    const s = await load(ctx);
    const a = s.asks.find((x) => x.id === cfg.id);
    if (!a || a.status !== "open") throw new Error("no open ask " + cfg.id);
    Object.assign(a, { status: "settled", answer: cfg.answer, by: cfg.by });
    await save(ctx, s);
    ctx.services.parking.wake(a.workflow, a.runId);
    return { ok: true };
  `);

/** Work a person starts, as the package's own page would ask for it. */
const BEGIN = step("acme/people/begin", "z.object({ workflow: z.string(), task: z.string(), key: z.string().optional() })", `
    if (cfg.workflow === "?bag") return { humanStart: !!ctx.services.humanStart, humanStarts: !!ctx.services.humanStarts };
    if (!ctx.services.humanStart) return { none: true };
    return await ctx.services.humanStart.start(cfg);
  `);

const MANIFEST = "package: acme/people\nversion: 0.1.0\nprovides:\n  human:\n    ask: ask\n    settled: settled\n    cancel: cancel\n";
const PEOPLE: Record<string, string> = { "strut.yaml": MANIFEST, "steps/ask.ts": ASK, "steps/settled.ts": SETTLED, "steps/cancel.ts": CANCEL, "steps/answer.ts": ANSWER, "steps/begin.ts": BEGIN };

async function writeTree(dir: string, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}

async function makeServer(dir: string) {
  await mkdir(dir, { recursive: true });
  const workspace = new WorkspaceManager(dir);
  const strut = await createStrut({
    workspace,
    serveUi: false,
    enableChat: false,
    scheduler: false,
    autoResume: false,
    wakeDelayMs: 0,
    job: false,
    builder: false,
    orchestrator: false,
    systemWorkflows: false,
    browserWorkflows: false,
    privacyWorkflows: false,
    mediaWorkflows: false,
    views: false,
    concepts: false,
    stt: false,
    jamie: false,
    earnings: false,
    tasksApp: false,
  });
  return { strut, workspace, dir };
}
const storeOf = async (strut: Strut): Promise<Store> => (STORES[strut.dataDir] ??= { asks: [], calls: [] });

async function install(strut: Strut, src: string, files: Record<string, string> = PEOPLE): Promise<Response> {
  return strut.app.request("/packages/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ref: `file:${await writeTree(src, files)}` }) });
}
async function launch(strut: Strut, wf: string, body: Record<string, unknown> = {}): Promise<string> {
  const res = await strut.app.request(`/workflows/${wf}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {}, ...body }) });
  assert.equal(res.status, 202, await res.clone().text());
  return ((await res.json()) as { runId: string }).runId;
}
async function summaryWhen(strut: Strut, wf: string, runId: string, pred: (s: RunSummary) => boolean, ms = 5000): Promise<RunSummary> {
  const deadline = Date.now() + ms;
  for (;;) {
    const s = await strut.store.getRunSummary(wf, runId);
    if (s && pred(s)) return s;
    if (Date.now() > deadline) throw new Error(`no summary matched (last: ${JSON.stringify(s?.status)})`);
    await sleep(10);
  }
}
async function released(strut: Strut, wf: string, runId: string) {
  const deadline = Date.now() + 2000;
  for (;;) {
    const active = (await (await strut.app.request("/runs/active")).json()) as Array<{ workflow: string; runId: string }>;
    if (!active.some((r) => r.workflow === wf && r.runId === runId)) return;
    if (Date.now() > deadline) throw new Error("the run kept its controller");
    await sleep(10);
  }
}
const waiting = async (strut: Strut, wf: string, runId: string) => {
  const s = await summaryWhen(strut, wf, runId, (x) => x.status === "waiting");
  await released(strut, wf, runId);
  return s;
};
const ended = async (strut: Strut, wf: string, runId: string) => {
  const s = await summaryWhen(strut, wf, runId, (x) => x.status !== "waiting" && x.status !== "running");
  await released(strut, wf, runId);
  return s;
};
/** The package's `answer` step, as its own page would call it. */
async function answer(strut: Strut, id: string, value: unknown, by = "ann") {
  const r = await runSingleStep("acme/people/answer", strut.getRegistry(), strut.services, { config: { id, answer: value, by }, literalConfig: true });
  assert.equal(r.status, "success", r.error?.message);
}

describe("provides.human in strut.yaml", () => {
  let root = "";
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-human-provider-"));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it("names the package's own steps, read as their full types", async () => {
    const info = await readPackage(await writeTree(join(root, "ok"), PEOPLE));
    assert.deepEqual(info.human, { ask: "acme/people/ask", settled: "acme/people/settled", cancel: "acme/people/cancel" });
    const bare = await readPackage(await writeTree(join(root, "bare"), { ...PEOPLE, "strut.yaml": "package: acme/people\nversion: 0.1.0\nprovides:\n  human:\n    ask: ask\n    settled: settled\n" }));
    assert.deepEqual(bare.human, { ask: "acme/people/ask", settled: "acme/people/settled" });
    // `declare`, the kinds of work an app on the package declares (src/tasks/app-types.ts).
    const takes = await readPackage(await writeTree(join(root, "takes"), { ...PEOPLE, "strut.yaml": MANIFEST + "    declare: answer\n" }));
    assert.equal(takes.human?.declare, "acme/people/answer");
  });

  it("refuses a step the package does not ship, a helper, a missing ask or settled, and a key it does not know", async () => {
    let n = 0;
    const head = "package: acme/people\nversion: 0.1.0\nprovides:\n  human:\n";
    const read = async (human: string, extra: Record<string, string> = {}) => readPackage(await writeTree(join(root, `bad-${++n}`), { ...PEOPLE, ...extra, "strut.yaml": head + human }));
    await assert.rejects(read("    ask: nope\n    settled: settled\n"), /provides\.human\.ask: "nope" is not a step of the package/);
    // Strut's own step, which a forge's entry may name, is not the package's.
    await assert.rejects(read("    ask: github/create-pr\n    settled: settled\n"), /provides\.human\.ask: "github\/create-pr" is not a step of the package/);
    await assert.rejects(read("    ask: _help\n    settled: settled\n", { "steps/_help.ts": "export const x = 1;\n" }), /provides\.human\.ask: "_help" is not a step of the package/);
    await assert.rejects(read("    ask: ask\n"), /provides\.human\.settled/);
    await assert.rejects(read("    ask: ask\n    settled: settled\n    declare: nope\n"), /provides\.human\.declare: "nope" is not a step of the package/);
    await assert.rejects(read("    ask: ask\n    settled: settled\n    wake: answer\n"), /bad_package/);
  });
});

describe("the box's package that answers human", () => {
  it("is the first by name that names one, and two are a problem", () => {
    const human = { ask: "b/x/ask", settled: "b/x/settled" };
    assert.equal(boxHumanProvider([{ package: "a/none" }]), undefined);
    assert.deepEqual(boxHumanProvider([{ package: "z/y", provides: { human: { ask: "z/y/ask", settled: "z/y/settled" } } }, { package: "b/x", provides: { human } }]), { package: "b/x", ...human });
    assert.deepEqual(humanProviderProblems([{ package: "b/x", provides: { human } }, { package: "a/none" }]), []);
    // In the order given: the one here, then the one coming.
    assert.match(humanProviderProblems([{ package: "z/y", provides: { human } }, { package: "b/x", provides: { human } }])[0]!, /^b\/x answers the human step \(provides\.human\), which z\/y answers here already/);
    assert.equal(humanProviderProblems([{ package: "b/x", provides: { human } }, { package: "b/x", provides: { human } }]).length, 0, "a package's own update is no second one");
  });

  it("a park target names the package and the ask", () => {
    assert.equal(humanTarget("acme/people", "ask-1"), "human:acme/people:ask-1");
    assert.deepEqual(humanTargetOf("human:acme/people:ask-1"), { package: "acme/people", id: "ask-1" });
    assert.deepEqual(humanTargetOf("human:acme/people:a:b"), { package: "acme/people", id: "a:b" });
    assert.equal(humanTargetOf("task:4f2c"), null);
    assert.equal(humanTargetOf("human:nopackage:1"), null);
  });
});

describe("a package answers the human step", () => {
  let dir = "";
  let strut: Strut;
  let workspace: WorkspaceManager;

  before(async () => {
    dir = join(tmpdir(), `strut-human-provider-${randomUUID()}`);
    ({ strut, workspace } = await makeServer(join(dir, "ws")));
    const res = await install(strut, join(dir, "src", "people"));
    assert.equal(res.status, 201, await res.clone().text());
    await workspace.publishWorkflow("pets", "v1", {
      steps: [
        { id: "review", type: "human", config: { task: "match", show: { lost: "{{ input.lost }}" }, withinHours: 2 } },
        { id: "done", type: "pack", config: { same: "{{ review.answer.same }}", by: "{{ review.by }}", task: "{{ review.task }}" } },
      ],
    });
  });
  after(async () => {
    await strut?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("says so on GET /packages, its steps by their full types", async () => {
    const { packages } = (await (await strut.app.request("/packages")).json()) as { packages: InstalledPackage[] };
    assert.deepEqual(packages.find((p) => p.package === "acme/people")!.provides, { human: { ask: "acme/people/ask", settled: "acme/people/settled", cancel: "acme/people/cancel" } });
  });

  it("an agent is not offered strut's own task store's steps (task/*): the work by people is the package's", () => {
    const offered = (services: unknown) =>
      Object.keys(buildRegistryTools(["task/types", "task/report", "task/grant", "task/*", "job/list"], strut.getRegistry(), { runId: "r", path: "orchestrator/turn", scope: {}, input: undefined, emit: async () => {}, services } as never, (d: unknown) => d));
    assert.deepEqual(offered(strut.services), ["job_list"]);
    // A box where no package answers `human`: strut's store is where the work is.
    const none = offered({ humanAsks: { provider: () => undefined } });
    for (const t of ["task_types", "task_report", "task_grant", "task_set_type", "job_list"]) assert.ok(none.includes(t), `${t} in ${none.join()}`);
  });

  it("a second package that answers is refused at install", async () => {
    const other: Record<string, string> = {
      "strut.yaml": "package: acme/crowd\nversion: 0.1.0\nprovides:\n  human:\n    ask: ask\n    settled: settled\n",
      "steps/ask.ts": ASK.replaceAll("acme/people", "acme/crowd"),
      "steps/settled.ts": SETTLED.replaceAll("acme/people", "acme/crowd"),
    };
    const res = await install(strut, join(dir, "src", "crowd"), other);
    assert.equal(res.status, 409, await res.clone().text());
    assert.match(((await res.json()) as { error: string }).error, /acme\/crowd answers the human step \(provides\.human\), which acme\/people answers here already/);
  });

  it("the ask goes to the package's step, the run parks on its id, and the package's wake brings the answer back as the step's output", async () => {
    const runId = await launch(strut, "pets", { input: { lost: "rex.jpg" } });
    const s = await waiting(strut, "pets", runId);
    const mine = (await storeOf(strut)).asks.filter((a) => a.runId === runId);
    assert.equal(mine.length, 1);
    const ask = mine[0]!;
    assert.deepEqual([ask.task, ask.workflow, ask.path, ask.show, ask.status], ["match", "pets", "pets/review", { lost: "rex.jpg" }, "open"]);
    assert.equal((ask as unknown as { withinHours: number }).withinHours, 2);
    assert.deepEqual(s.waitingOn, [`human:acme/people:${ask.id}`]);
    assert.deepEqual(await strut.tasks.capability.list({ runId }), [], "strut's own store made no task");
    // The step ran in its own package, with no person of its own.
    assert.deepEqual((await storeOf(strut)).calls.find((c) => c["step"] === "ask"), { step: "ask", package: "acme/people", actor: null });

    await answer(strut, ask.id, { same: true });
    const done = await ended(strut, "pets", runId);
    assert.equal(done.status, "success", JSON.stringify(done.error));
    assert.deepEqual(done.output, { same: true, by: "ann", task: ask.id });
    const log = await strut.store.getRunEvents("pets", runId);
    assert.deepEqual(log.filter((e) => e.type === "step.end" && e.path === "pets/review").at(-1)?.output, { answer: { same: true }, by: "ann", task: ask.id });
    assert.equal(log.find((e) => e.type === "run.resumed")?.woken, true);
    assert.equal((await storeOf(strut)).asks.filter((a) => a.runId === runId).length, 1, "the wake asked again and found the same ask");
  });

  it("a wake before the answer parks again on the same ask", async () => {
    const runId = await launch(strut, "pets", { input: { lost: "tom.jpg" } });
    const first = await waiting(strut, "pets", runId);
    strut.services.parking!.wake!("pets", runId);
    await summaryWhen(strut, "pets", runId, () => true);
    const deadline = Date.now() + 3000;
    for (;;) {
      const log = await strut.store.getRunEvents("pets", runId);
      if (log.some((e) => e.type === "run.resumed")) break;
      if (Date.now() > deadline) throw new Error("the wake resumed nothing");
      await sleep(10);
    }
    const again = await waiting(strut, "pets", runId);
    assert.deepEqual(again.waitingOn, first.waitingOn);
    assert.equal((await storeOf(strut)).asks.filter((a) => a.runId === runId).length, 1);
    // A wake for a run that does not wait is dropped.
    strut.services.parking!.wake!("pets", "no-such-run");
    await answer(strut, (await storeOf(strut)).asks.find((a) => a.runId === runId)!.id, { same: false });
    assert.equal((await ended(strut, "pets", runId)).status, "success");
  });

  it("a task type the package does not hold is strut's own task store's", async () => {
    const t = strut.tasks.capability;
    await t.setType("house-type", { app: "workers", answer: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } });
    await t.grant("bob", "house-type");
    await workspace.publishWorkflow("house", "v1", { steps: [{ id: "ask", type: "human", config: { task: "house-type" } }] });
    const runId = await launch(strut, "house");
    const s = await waiting(strut, "house", runId);
    const [task] = await t.list({ runId });
    assert.ok(task);
    assert.deepEqual(s.waitingOn, [`task:${task.id}`]);
    assert.equal((await storeOf(strut)).asks.filter((a) => a.runId === runId).length, 0);
    const got = await t.next("bob", { type: "house-type" });
    assert.ok(!("none" in got));
    await t.submit("bob", { lease: got.lease, answer: { ok: true } });
    const done = await ended(strut, "house", runId);
    assert.deepEqual(done.output, { answer: { ok: true }, by: "bob", task: task.id });
  });

  it("the package's refusal fails the step with its message, and onError runs", async () => {
    await workspace.publishWorkflow("late", "v1", {
      steps: [{ id: "ask", type: "human", config: { task: "late" }, options: { onError: { id: "fallback", type: "pack", config: { answer: "nobody" } } } }],
    });
    const done = await ended(strut, "late", await launch(strut, "late"));
    assert.equal(done.status, "success", JSON.stringify(done.error));
    assert.deepEqual(done.output, { answer: "nobody" });
    await workspace.publishWorkflow("late-hard", "v1", { steps: [{ id: "ask", type: "human", config: { task: "late" } }] });
    const failed = await ended(strut, "late-hard", await launch(strut, "late-hard"));
    assert.equal(failed.status, "error");
    assert.match(failed.error!.message, /task_expired: nobody answered in time/);
  });

  it("the cancel of a waiting run is told to the package's cancel step", async () => {
    const runId = await launch(strut, "pets", { input: { lost: "gone.jpg" } });
    await waiting(strut, "pets", runId);
    const ask = (await storeOf(strut)).asks.find((a) => a.runId === runId)!;
    const res = await strut.app.request(`/workflows/pets/runs/${runId}/cancel`, { method: "POST" });
    assert.equal(res.status, 202);
    assert.equal((await strut.store.getRunSummary("pets", runId))?.status, "cancelled");
    const after = await storeOf(strut);
    assert.equal(after.asks.find((a) => a.id === ask.id)!.status, "cancelled");
    assert.deepEqual(after.calls.find((c) => c["step"] === "cancel" && c["id"] === ask.id), { step: "cancel", id: ask.id, workflow: "pets", runId });
  });

  it("the cancel of a live run, its ask parked beside a branch still running, is told to the package's cancel step", async () => {
    await workspace.publishWorkflow("watched", "v1", {
      steps: [
        { id: "review", type: "human", config: { task: "match" }, depends: [] },
        { id: "watch", type: "loop", config: { maxIterations: 10000, until: "{{ false }}", body: { id: "tick", type: "wait", config: { durationMs: 10 } } }, depends: [] },
      ],
    });
    const runId = await launch(strut, "watched");
    const deadline = Date.now() + 3000;
    while (!(await strut.store.getRunEvents("watched", runId)).some((e) => e.type === "step.parked" && e.path === "watched/review")) {
      if (Date.now() > deadline) throw new Error("the ask never parked");
      await sleep(10);
    }
    const ask = (await storeOf(strut)).asks.find((a) => a.runId === runId)!;
    assert.equal(ask.status, "open");
    assert.equal((await strut.store.getRunSummary("watched", runId))?.status, undefined, "the run is live, not waiting");

    const res = await strut.app.request(`/workflows/watched/runs/${runId}/cancel`, { method: "POST" });
    assert.equal(res.status, 202);
    const done = await ended(strut, "watched", runId);
    assert.equal(done.status, "cancelled");
    assert.equal(done.waitingOn, undefined);
    const after = await storeOf(strut);
    assert.equal(after.asks.find((a) => a.id === ask.id)!.status, "cancelled", "nothing left for a worker to pick");
    assert.deepEqual(after.calls.find((c) => c["step"] === "cancel" && c["id"] === ask.id), { step: "cancel", id: ask.id, workflow: "watched", runId });
  });

  it("refused where nothing could wake the run: a single-step run", async () => {
    const r = await runSingleStep("human", strut.getRegistry(), strut.services, { config: { task: "match" }, literalConfig: true });
    assert.equal(r.status, "error");
    assert.match(r.error!.message, /park_refused/);
  });
});

describe("a package's ask that settled while no strut ran", () => {
  it("the next boot asks the package's settled step and wakes the run", async () => {
    const dir = join(tmpdir(), `strut-human-provider-${randomUUID()}`);
    const one = await makeServer(join(dir, "ws"));
    let two: Awaited<ReturnType<typeof makeServer>> | undefined;
    try {
      assert.equal((await install(one.strut, join(dir, "src", "people"))).status, 201);
      await one.workspace.publishWorkflow("survive", "v1", { steps: [{ id: "ask", type: "human", config: { task: "match" } }] });
      const runId = await launch(one.strut, "survive");
      await waiting(one.strut, "survive", runId);
      const s = await storeOf(one.strut);
      await one.strut.close();

      // Answered with no wake: the package's own store alone.
      const ask = s.asks.find((a) => a.runId === runId)!;
      Object.assign(ask, { status: "settled", answer: { same: false }, by: "cy" });

      two = await makeServer(join(dir, "ws"));
      const done = await ended(two.strut, "survive", runId);
      assert.equal(done.status, "success", JSON.stringify(done.error));
      assert.deepEqual(done.output, { answer: { same: false }, by: "cy", task: ask.id });
      assert.ok((await storeOf(two.strut)).calls.some((c) => c["step"] === "settled" && c["id"] === ask.id));
    } finally {
      await one.strut.close().catch(() => {});
      await two?.strut.close().catch(() => {});
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("a run that may not ask a package's people", () => {
  const PEER = "human-provider-peer-key";
  let saved: string | undefined;
  before(() => {
    saved = process.env["STRUT_PEER_KEY"];
    process.env["STRUT_PEER_KEY"] = PEER;
  });
  after(() => {
    if (saved === undefined) delete process.env["STRUT_PEER_KEY"];
    else process.env["STRUT_PEER_KEY"] = saved;
  });

  it("a run another strut launched with no person's credential never reaches the package: the task store's own rule answers it", async () => {
    const dir = join(tmpdir(), `strut-human-provider-${randomUUID()}`);
    const { strut, workspace } = await makeServer(join(dir, "ws"));
    try {
      assert.equal((await install(strut, join(dir, "src", "people"))).status, 201);
      await workspace.createWorkflow("peer-ask", "name: peer-ask\npeer: true\nsteps:\n  - id: ask\n    type: human\n    config:\n      task: match\n");
      const res = await strut.app.request("/workflows/peer-ask/run", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${PEER}` }, body: JSON.stringify({ input: {} }) });
      assert.equal(res.status, 202, await res.clone().text());
      const { runId } = (await res.json()) as { runId: string };
      const done = await ended(strut, "peer-ask", runId);
      assert.equal(done.status, "error");
      assert.match(done.error!.message, /^refused: a stranger's free public run, a run another strut launched without a person's credential/);
      assert.deepEqual((await storeOf(strut)).asks, [], "the package was never asked");
    } finally {
      await strut.close().catch(() => {});
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("work a person starts", () => {
  const flow = (steps: Array<Record<string, unknown>>) => ({ name: "scan", steps: steps.map((s) => ({ config: {}, ...s })) as never });
  const ask = { id: "scan", type: "human", config: { task: "match" } };

  it("begins with the human step of that work, and everything else waits on it", () => {
    assert.equal(firstAsk(flow([ask, { id: "title", type: "pack" }, { id: "save", type: "pack" }]), "match"), "scan/scan");
    // Branches after it, each waiting on it or on a step that does.
    assert.equal(firstAsk(flow([ask, { id: "a", type: "pack", depends: ["scan"] }, { id: "b", type: "pack", depends: "scan" }, { id: "c", type: "pack", depends: ["a", "b"] }]), "match"), "scan/scan");
    assert.equal(firstAsk(flow([ask]), "match"), "scan/scan");
  });

  it("is not one where anything runs before a person takes it up, or that asks for other work", () => {
    assert.equal(firstAsk(flow([ask, { id: "early", type: "pack", depends: [] }]), "match"), undefined);
    assert.equal(firstAsk(flow([{ id: "prep", type: "pack" }, ask]), "match"), undefined);
    assert.equal(firstAsk(flow([{ ...ask, depends: ["prep"] }, { id: "prep", type: "pack", depends: [] }]), "match"), undefined);
    assert.equal(firstAsk(flow([ask, { id: "a", type: "pack", depends: ["b"] }, { id: "b", type: "pack", depends: [] }]), "match"), undefined);
    assert.equal(firstAsk(flow([ask]), "other"), undefined);
    assert.equal(firstAsk(flow([]), "match"), undefined);
  });

  let dir = "";
  let strut: Strut;
  let workspace: WorkspaceManager;
  before(async () => {
    dir = join(tmpdir(), `strut-human-start-${randomUUID()}`);
    ({ strut, workspace } = await makeServer(join(dir, "ws")));
    assert.equal((await install(strut, join(dir, "src", "people"))).status, 201);
    await workspace.publishWorkflow("scan", "v1", {
      steps: [
        { id: "scan", type: "human", config: { task: "match" } },
        { id: "done", type: "pack", config: { got: "{{ scan.answer }}" } },
      ],
    });
    await workspace.setWorkflowOwner("scan", "olga");
    await workspace.publishWorkflow("busy", "v1", {
      steps: [
        { id: "scan", type: "human", config: { task: "match" } },
        { id: "early", type: "pack", config: { x: 1 }, depends: [] },
      ],
    });
  });
  after(async () => {
    await strut?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const begin = async (config: Record<string, unknown>, actor?: string) =>
    runSingleStep("acme/people/begin", strut.getRegistry(), strut.services, { config, literalConfig: true, ...(actor ? { actor, principal: actor } : {}) });

  it("a person's call starts the run as the workflow's owner, and answers the ask it makes", async () => {
    const r = await begin({ workflow: "scan", task: "match" }, "wendy");
    assert.equal(r.status, "success", r.error?.message);
    const started = r.output as { workflow: string; runId: string; path: string };
    assert.equal(started.workflow, "scan");
    assert.equal(started.path, "scan/scan");
    const s = await waiting(strut, "scan", started.runId);
    // Its owner's run, who pays: never the person who started it.
    assert.deepEqual([s.actor, s.principal], ["olga", "olga"]);
    const made = (await storeOf(strut)).asks.filter((a) => a.runId === started.runId);
    assert.deepEqual(made.map((a) => [a.workflow, a.path, a.task]), [["scan", started.path, "match"]]);
    await answer(strut, made[0]!.id, { pages: 3 });
    assert.deepEqual((await ended(strut, "scan", started.runId)).output, { got: { pages: 3 } });
  });

  it("many people at once each start their own", async () => {
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => begin({ workflow: "scan", task: "match" }, `w${i}`)));
    const ids = all.map((r) => (assert.equal(r.status, "success", r.error?.message), (r.output as { runId: string }).runId));
    assert.equal(new Set(ids).size, 20);
    for (const id of ids) await waiting(strut, "scan", id);
  });

  it("is refused with no person, for a workflow that runs anything first, and for one that is not here", async () => {
    assert.match((await begin({ workflow: "scan", task: "match" })).error?.message ?? "", /human_start_fenced: work is started for the person who takes it up/);
    assert.match((await begin({ workflow: "busy", task: "match" }, "wendy")).error?.message ?? "", /not_started_by_a_person: busy does not begin by asking for match/);
    assert.match((await begin({ workflow: "scan", task: "other" }, "wendy")).error?.message ?? "", /not_started_by_a_person/);
    assert.match((await begin({ workflow: "nope", task: "match" }, "wendy")).error?.message ?? "", /unknown_workflow: no workflow nope here/);
  });

  it("a package that does not answer the human step has none", async () => {
    const other: Record<string, string> = {
      "strut.yaml": "package: acme/other\nversion: 0.1.0\n",
      "steps/begin.ts": BEGIN.replaceAll("acme/people", "acme/other"),
    };
    assert.equal((await install(strut, join(dir, "src", "other"), other)).status, 201);
    const r = await runSingleStep("acme/other/begin", strut.getRegistry(), strut.services, { config: { workflow: "scan", task: "match" }, literalConfig: true, actor: "wendy", principal: "wendy" });
    assert.deepEqual(r.output, { none: true });
    // Neither package holds the server's own starter: the one that answers holds it bound.
    const bag = async (type: string) => (await runSingleStep(type, strut.getRegistry(), strut.services, { config: { workflow: "?bag", task: "match" }, literalConfig: true, actor: "wendy", principal: "wendy" })).output;
    assert.deepEqual(await bag("acme/people/begin"), { humanStart: true, humanStarts: false });
    assert.deepEqual(await bag("acme/other/begin"), { humanStart: false, humanStarts: false });
  });
});
