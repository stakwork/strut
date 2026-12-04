/**
 * A public run its launcher paid for asks a person (plans/visitor-tasks.md):
 * the launcher's budget sets what is set aside, each task's pay is counted
 * against it before the task is made, the run waits without a slot in
 * flight, and its end charges the pay its answers earned — against the fake
 * wallet, with a worker answering through the task store.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createStrut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { createRegistry } from "./steps/registry.js";
import { FakeWallet } from "./payments/fake-wallet.js";
import { lightningCapability } from "./payments/lightning.js";
import type { ExchangeRate } from "./payments/rate.js";

const KEY = "public-tasks-key";
const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const json = { "content-type": "application/json" };
const RATE = 100_000; // dollars per bitcoin: 1000 sats is $1
const WORKER = "secp:worker-1";
const TYPE = "errand";
const fixedRate = async (): Promise<ExchangeRate> => ({ usdPerBtc: RATE, at: new Date().toISOString(), source: "test" });

/** One task for each of `count`, all at once; `budget_usd` is the launcher's. */
const errandYaml = (name: string, human = "") =>
  `name: ${name}
input:
  note: { type: string, default: hang it }
  count: { type: number, default: 1 }
  budget_usd: { type: number, default: 1 }
steps:
  - id: each
    type: foreach
    config:
      items: "{{ input.count }}"
      concurrency: 10
      body:
        id: ask
        type: human
        config:
          task: ${TYPE}
          show:
            note: "{{ input.note }}"
${human}`;

interface Challenge402 {
  usd: number;
  sats: number;
  invoice: string;
  macaroon: string;
}

describe("a paid public run that asks a person", () => {
  let dir: string;
  let savedKey: string | undefined;
  const open: Array<{ close(): Promise<void> }> = [];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-public-tasks-"));
    savedKey = process.env["STRUT_API_KEY"];
    process.env["STRUT_API_KEY"] = KEY;
  });
  afterEach(async () => {
    for (const s of open.splice(0)) await s.close();
    if (savedKey === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = savedKey;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const boot = async (o: { runnable: unknown[]; workflows?: Record<string, string>; type?: Record<string, unknown>; maxInFlight?: number; wakeDelayMs?: number; onDisk?: boolean; owner?: { owner: string; sats: number } }) => {
    const wallet = new FakeWallet();
    const strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      // On disk: the run's files, the task store and the ledger as a server keeps them.
      ...(o.onDisk ? {} : { store: new MemoryRunStore() }),
      serveUi: false,
      scheduler: false,
      enableChat: false,
      autoResume: false,
      wakeDelayMs: o.wakeDelayMs ?? 0,
      registry: await createRegistry([]),
      services: { lightning: lightningCapability(wallet) },
      payments: { rate: fixedRate },
      publicRuns: { ...(o.maxInFlight ? { maxInFlight: o.maxInFlight } : {}) },
    });
    open.push(strut);
    for (const [name, yaml] of Object.entries({ errand: errandYaml("errand"), ...(o.workflows ?? {}) })) {
      await strut.workspace.createWorkflow(name, yaml);
      await strut.workspace.setWorkflowOwner(name, "owner-1");
    }
    const t = strut.tasks.capability;
    if (o.owner) {
      await strut.tasks.owners.open(o.owner.owner);
      await strut.tasks.owners.credit({ owner: o.owner.owner, kind: "deposit", sats: o.owner.sats, key: "seed" });
    }
    await t.setType(TYPE, {
      app: "workers",
      answer: { type: "object", properties: { done: { type: "boolean" } }, required: ["done"] },
      open: false,
      paySats: 1000,
      ...(o.type ?? {}),
    });
    await t.grant(WORKER, TYPE);
    const put = await strut.app.request("/public-view", { method: "PUT", headers: auth, body: JSON.stringify({ runnable: o.runnable }) });
    assert.equal(put.status, 200, await put.clone().text());

    const launch = (name: string, body: unknown, credential?: string) =>
      strut.app.request(`/public/workflows/${encodeURIComponent(name)}/run`, {
        method: "POST",
        headers: { ...json, ...(credential ? { authorization: `L402 ${credential}` } : {}) },
        body: JSON.stringify(body),
      });
    /** Launch, pay the invoice it asks, launch again: the run and what paid for it. */
    const paidLaunch = async (name: string, input: Record<string, unknown>) => {
      const first = await launch(name, { input });
      assert.equal(first.status, 402, await first.clone().text());
      const c = (await first.json()) as Challenge402;
      const credential = `${c.macaroon}:${wallet.settle(c.invoice)}`;
      const res = await launch(name, { input }, credential);
      assert.equal(res.status, 202, await res.clone().text());
      return { ...((await res.json()) as { runId: string; token: string; credit?: Record<string, number> }), credential, challenge: c };
    };
    const view = async (name: string, runId: string, token: string, wait = 0) => {
      const res = await strut.app.request(`/public/workflows/${encodeURIComponent(name)}/runs/${runId}?t=${encodeURIComponent(token)}${wait ? `&wait=${wait}` : ""}`);
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as Record<string, any>;
    };
    const credit = async (credential: string) => {
      const res = await strut.app.request("/public/credit", { headers: { authorization: `L402 ${credential}` } });
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as Record<string, any>;
    };
    /** Until the run's summary reads `status`. */
    const until = async (name: string, runId: string, status: string, ms = 5000) => {
      const deadline = Date.now() + ms;
      for (;;) {
        const s = await strut.store.getRunSummary(name, runId);
        if (s?.status === status) return s;
        if (Date.now() > deadline) throw new Error(`run ${runId} never read ${status} (last: ${JSON.stringify(s?.status)}, ${JSON.stringify(s?.error)})`);
        await sleep(10);
      }
    };
    /** Until `n` tasks of the run are open. */
    const openTasks = async (runId: string, n: number, ms = 5000) => {
      const deadline = Date.now() + ms;
      for (;;) {
        const list = (await t.list({ runId })).filter((x) => x.status === "open");
        if (list.length === n) return list;
        if (Date.now() > deadline) throw new Error(`run ${runId} has ${list.length} open tasks, not ${n}`);
        await sleep(10);
      }
    };
    const answer = async () => {
      const got = await t.next(WORKER, { type: TYPE });
      assert.ok(!("none" in got), "a task to take");
      await t.submit(WORKER, { lease: got.lease, answer: { done: true } });
      return got;
    };
    return { strut, wallet, tasks: t, launch, paidLaunch, view, credit, until, openTasks, answer };
  };

  const ITEM = { kind: "workflow", name: "errand", markup: 1.2, capUsd: 50, budget: "budget_usd" };

  it("the budget sets the invoice; the run waits for its workers and is charged what their answers were paid, plus the markup", async () => {
    const { paidLaunch, view, credit, until, openTasks, answer } = await boot({ runnable: [ITEM] });
    const r = await paidLaunch("errand", { note: "hang the poster", count: 2, budget_usd: 3 });
    assert.equal(r.challenge.usd, 3.6, "base 0 + 1.2 × the $3 budget");
    assert.equal(r.challenge.sats, 3600);
    assert.equal(r.credit!["held_usd"], 3.6);

    // Two tasks, each showing the launcher's own words; the run waits.
    const made = await openTasks(r.runId, 2);
    assert.deepEqual(made.map((x) => x.show), [{ note: "hang the poster" }, { note: "hang the poster" }]);
    await until("errand", r.runId, "waiting");
    const waiting = await view("errand", r.runId, r.token);
    assert.equal(waiting.status, "waiting");
    assert.equal(waiting.charged, undefined, "not charged while it waits");
    assert.equal(waiting.charge_pending, undefined);
    assert.equal((await credit(r.credential)).held_usd, 3.6, "its hold stays while it waits");

    await answer();
    await openTasks(r.runId, 1);
    await until("errand", r.runId, "waiting");
    await answer();
    const done = await view("errand", r.runId, r.token, 10);
    assert.equal(done.status, "success");
    assert.equal(done.totals.cost, 2, "two answers at 1000 sats, $1 each");
    assert.equal(done.charged, 2.4, "1.2 × what the workers were paid");
    const bal = await credit(r.credential);
    assert.deepEqual({ paid: bal.paid_usd, spent: bal.spent_usd, held: bal.held_usd, remaining: bal.remaining_usd }, { paid: 3.6, spent: 2.4, held: 0, remaining: 1.2 });
  });

  it("on a type an owner pays for (plans/task-owners.md), a paid public run still pays its tasks from its own credit", async () => {
    // 100 sats in the owner's account would not cover one task's 1000.
    const { strut, paidLaunch, view, openTasks, until, answer } = await boot({ runnable: [ITEM], owner: { owner: "acme", sats: 100 }, type: { owner: "acme", publicRuns: true } });
    const r = await paidLaunch("errand", { count: 1, budget_usd: 2 });
    const [made] = await openTasks(r.runId, 1);
    assert.equal(made!.payer, undefined, "the run pays, not the owner");
    await until("errand", r.runId, "waiting");
    await answer();
    const done = await view("errand", r.runId, r.token, 10);
    assert.equal(done.status, "success");
    assert.equal(done.charged, 1.2, "the run is charged its answer's pay, plus the markup");
    const acme = (await strut.tasks.owners.get("acme")).owner;
    assert.deepEqual([acme.heldMsat, acme.spentMsat, acme.freeMsat], [0, 0, 100_000], "the owner's account is untouched");
  });

  it("an owner's type a paid public run may not ask unless its owner opened it to them (publicRuns)", async () => {
    const { paidLaunch, until, tasks } = await boot({ runnable: [ITEM], owner: { owner: "acme", sats: 5000 }, type: { owner: "acme" } });
    const r = await paidLaunch("errand", { count: 1, budget_usd: 2 });
    const failed = await until("errand", r.runId, "error");
    assert.match(failed.error!.message, /refused: task type errand is acme's, and it is not open to paid public runs/);
    assert.deepEqual(await tasks.list({ runId: r.runId }), []);
  });

  it("a task whose pay would pass the budget is refused before it is made, and a run that ends with tasks open closes them", async () => {
    const { tasks, paidLaunch, view, credit, until } = await boot({ runnable: [ITEM] });
    // $2 buys two tasks at $1; the third is refused, which fails the run.
    const r = await paidLaunch("errand", { count: 3, budget_usd: 2 });
    const failed = await until("errand", r.runId, "error");
    assert.match(failed.error!.message, /refused: this task pays \$1\.00 and the run has \$0\.00 left of the \$2\.00 it set aside/);
    const all = await tasks.list({ runId: r.runId });
    assert.equal(all.length, 2, "the third was never made");
    assert.deepEqual([...new Set(all.map((x) => x.status))], ["cancelled"], "nothing of an ended run stays open to be answered");
    const got = await tasks.next(WORKER, { type: TYPE });
    assert.ok("none" in got, "no work left of it");
    const done = await view("errand", r.runId, r.token, 5);
    assert.equal(done.charged, 0, "nobody was paid, nothing is charged");
    assert.equal((await credit(r.credential)).remaining_usd, 2.4, "what it set aside is the launcher's again");
  });

  it("each launcher's budget pays only that launcher's tasks", async () => {
    const { paidLaunch, view, credit, until, openTasks, answer } = await boot({ runnable: [ITEM] });
    const a = await paidLaunch("errand", { note: "a", count: 1, budget_usd: 1 });
    const b = await paidLaunch("errand", { note: "b", count: 1, budget_usd: 5 });
    await openTasks(a.runId, 1);
    await openTasks(b.runId, 1);
    await until("errand", a.runId, "waiting");
    await until("errand", b.runId, "waiting");
    // The older task is handed out first: a's.
    const first = await answer();
    assert.deepEqual(first.show, { note: "a" });
    const doneA = await view("errand", a.runId, a.token, 10);
    assert.equal(doneA.charged, 1.2);
    const balA = await credit(a.credential);
    const balB = await credit(b.credential);
    assert.deepEqual({ spent: balA.spent_usd, held: balA.held_usd, remaining: balA.remaining_usd }, { spent: 1.2, held: 0, remaining: 0 });
    assert.deepEqual({ spent: balB.spent_usd, held: balB.held_usd, remaining: balB.remaining_usd }, { spent: 0, held: 6, remaining: 0 }, "b's credit is untouched by a's task");
  });

  it("the budget is the launch's: a number above 0, at most the item's cap", async () => {
    const { launch } = await boot({ runnable: [ITEM] });
    for (const [input, re] of [
      [{ budget_usd: 0 }, /input: budget_usd: this run's budget in dollars, a number above 0/],
      [{ budget_usd: -1 }, /a number above 0/],
      [{ budget_usd: 51 }, /input: budget_usd: at most 50 \(dollars\) a run of "errand"/],
    ] as const) {
      const res = await launch("errand", { input });
      assert.equal(res.status, 400, await res.clone().text());
      assert.match(((await res.json()) as { error: string }).error, re);
    }
  });

  it("a waiting run holds no slot in flight, and the same key finds it", async () => {
    const { wallet, launch, paidLaunch, until, openTasks } = await boot({ runnable: [ITEM], maxInFlight: 1 });
    const a = await paidLaunch("errand", { note: "a", budget_usd: 1 });
    await openTasks(a.runId, 1);
    await until("errand", a.runId, "waiting");
    // With one slot and a's run waiting, b's still launches.
    const b = await paidLaunch("errand", { note: "b", budget_usd: 1 });
    await openTasks(b.runId, 1);
    await until("errand", b.runId, "waiting");

    // The same credential and key as a waiting run is that run, nothing more set aside.
    const first = await launch("errand", { input: { note: "c", budget_usd: 1 }, key: "once" });
    const c = (await first.json()) as Challenge402;
    const credential = `${c.macaroon}:${wallet.settle(c.invoice)}`;
    const one = (await (await launch("errand", { input: { note: "c", budget_usd: 1 }, key: "once" }, credential)).json()) as { runId: string };
    await openTasks(one.runId, 1);
    await until("errand", one.runId, "waiting");
    const again = await launch("errand", { input: { note: "c", budget_usd: 1 }, key: "once" }, credential);
    assert.equal(again.status, 202, await again.clone().text());
    assert.deepEqual({ ...((await again.json()) as Record<string, unknown>), token: undefined }, { runId: one.runId, existing: true, token: undefined });
  });

  it("the launcher's cancel closes the open tasks and charges what was already paid", async () => {
    const { strut, tasks, paidLaunch, view, credit, until, openTasks, answer } = await boot({ runnable: [ITEM] });
    const r = await paidLaunch("errand", { count: 2, budget_usd: 2 });
    await openTasks(r.runId, 2);
    await until("errand", r.runId, "waiting");
    await answer();
    await openTasks(r.runId, 1);
    await until("errand", r.runId, "waiting");
    const res = await strut.app.request(`/public/workflows/errand/runs/${r.runId}/cancel?t=${encodeURIComponent(r.token)}`, { method: "POST" });
    assert.equal(res.status, 202, await res.clone().text());
    const done = await view("errand", r.runId, r.token, 5);
    assert.equal(done.status, "cancelled");
    assert.equal(done.charged, 1.2, "the one answer's pay, by the rule: a cancelled run is charged as one that ended");
    assert.deepEqual((await tasks.list({ runId: r.runId })).map((x) => x.status).sort(), ["cancelled", "settled"]);
    assert.equal((await credit(r.credential)).remaining_usd, 1.2);
  });

  it("an answer paid just before the cancel, which the run never woke to, is charged all the same", async () => {
    // The wake is a minute away: the run is cancelled where it waits, with
    // the answer in the task store and no `human` step having returned it.
    const { strut, paidLaunch, view, credit, until, openTasks, answer } = await boot({ runnable: [ITEM], wakeDelayMs: 60_000 });
    const r = await paidLaunch("errand", { count: 2, budget_usd: 2 });
    await openTasks(r.runId, 2);
    await until("errand", r.runId, "waiting");
    await answer();
    const res = await strut.app.request(`/public/workflows/errand/runs/${r.runId}/cancel?t=${encodeURIComponent(r.token)}`, { method: "POST" });
    assert.equal(res.status, 202, await res.clone().text());
    const done = await view("errand", r.runId, r.token, 5);
    assert.equal(done.status, "cancelled");
    assert.equal(done.totals?.cost ?? 0, 0, "the run's own log never saw the answer");
    assert.equal(done.charged, 1.2, "the worker was paid, so the launcher is charged");
    assert.equal((await credit(r.credential)).remaining_usd, 1.2);
  });

  it("refuses what would be paid and never charged: several workers on one task, a type that pays on OK", async () => {
    const copies = errandYaml("copies").replace("          show:", "          copies: 2\n          show:");
    const a = await boot({ runnable: [{ ...ITEM, name: "copies" }], workflows: { copies }, type: { copies: { max: 3, agree: 1 } } });
    const r = await a.paidLaunch("copies", { budget_usd: 5 });
    const failed = await a.until("copies", r.runId, "error");
    assert.match(failed.error!.message, /refused: a run its launcher paid for asks one worker a task: copies is 2/);
    assert.deepEqual(await a.tasks.list({ runId: r.runId }), []);

    const b = await boot({ runnable: [ITEM], type: { payOn: "ok" } });
    const r2 = await b.paidLaunch("errand", { budget_usd: 5 });
    const failed2 = await b.until("errand", r2.runId, "error");
    assert.match(failed2.error!.message, /refused: task type errand pays once an answer is marked OK/);
    assert.deepEqual(await b.tasks.list({ runId: r2.runId }), []);
  });

  it("a template: each task in a subflow that returns the answer without who gave it, one nobody could be asked passed over", async () => {
    // What a box's template looks like (plans/visitor-tasks.md, "the
    // template"): the body is a subflow whose last step packs what the
    // launcher is shown, and the `human` step's `onError` passes over a task
    // that was refused or never answered (a foreach body's own `options`
    // are not read: the fallback sits on the step inside the subflow).
    const one = `name: one
input:
  note: { type: string }
steps:
  - id: ask
    type: human
    config:
      task: ${TYPE}
      show:
        note: "{{ input.note }}"
    options:
      onError:
        id: none
        type: pack
        config:
          skipped: true
  - id: result
    type: pack
    config:
      done: "{{ ask.answer?.done ?? false }}"
      skipped: "{{ ask.skipped ?? false }}"
`;
    const many = `name: many
input:
  note: { type: string, default: hang it }
  count: { type: number, default: 1 }
  budget_usd: { type: number }
steps:
  - id: each
    type: foreach
    config:
      items: "{{ input.count }}"
      concurrency: 10
      body:
        id: one
        type: subflow
        config:
          workflow: one
          input:
            note: "{{ input.note }}"
  - id: result
    type: pack
    config:
      answers: "{{ each.filter(a => a.done) }}"
      skipped: "{{ each.filter(a => a.skipped).length }}"
`;
    const { tasks, paidLaunch, view, credit, until, openTasks, answer } = await boot({ runnable: [{ ...ITEM, name: "many" }], workflows: { one, many } });
    // Three asked on a budget for two: two tasks are made, the third passed over.
    const r = await paidLaunch("many", { count: 3, budget_usd: 2 });
    await openTasks(r.runId, 2);
    await until("many", r.runId, "waiting");
    await answer();
    await openTasks(r.runId, 1);
    await until("many", r.runId, "waiting");
    await answer();
    const done = await view("many", r.runId, r.token, 10);
    assert.equal(done.status, "success", JSON.stringify(done.error));
    assert.deepEqual(done.output, { answers: [{ done: true, skipped: false }, { done: true, skipped: false }], skipped: 1 });
    assert.ok(!JSON.stringify(done.output).includes(WORKER), "the launcher is never shown who answered");
    assert.equal(done.charged, 2.4);
    assert.equal((await tasks.list({ runId: r.runId })).length, 2);
    assert.equal((await credit(r.credential)).remaining_usd, 0);
  });

  it("a file each way: the launcher's file is the workers' to open, a worker's photo is the launcher's to read, and nothing else is", async () => {
    const jpeg = (fill: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, fill)]);
    const one = `name: photo-one
input:
  note: { type: string }
  files: { type: json, default: [] }
steps:
  - id: ask
    type: human
    config:
      task: ${TYPE}
      show:
        note: "{{ input.note }}"
      files: "{{ input.files }}"
  - id: result
    type: pack
    config:
      said: "{{ ask.answer.said }}"
      photo: "{{ ask.attachments ? ask.attachments[0] : null }}"
`;
    const photos = `name: photos
input:
  note: { type: string }
  budget_usd: { type: number }
  files: { type: json, default: [] }
steps:
  - id: each
    type: foreach
    config:
      items: 1
      body:
        id: one
        type: subflow
        config:
          workflow: photo-one
          input:
            note: "{{ input.note }}"
            files: "{{ input.files }}"
  - id: result
    type: pack
    config:
      answers: "{{ each }}"
      artifacts: "{{ each.filter(a => a.photo).map(a => a.photo) }}"
`;
    const { strut, wallet, tasks, launch, view, until, openTasks } = await boot({
      onDisk: true,
      runnable: [{ ...ITEM, name: "photos", attachments: true }],
      workflows: { "photo-one": one, photos },
      type: { answer: { type: "object", properties: { said: { type: "string" } } }, attachments: { max: 1, min: 1, types: ["image/*"] } },
    });
    const body = { input: { note: "hang this", budget_usd: 1, files: ["attachments/*"] }, attachments: [{ name: "poster.jpg", mediaType: "image/jpeg", data: jpeg(1).toString("base64") }] };
    const first = await launch("photos", body);
    assert.equal(first.status, 402, await first.clone().text());
    const c = (await first.json()) as Challenge402;
    const res = await launch("photos", body, `${c.macaroon}:${wallet.settle(c.invoice)}`);
    assert.equal(res.status, 202, await res.clone().text());
    const r = (await res.json()) as { runId: string; token: string };

    // The worker is handed the launcher's poster with the task.
    await openTasks(r.runId, 1);
    await until("photos", r.runId, "waiting");
    const got = await tasks.next(WORKER, { type: TYPE });
    assert.ok(!("none" in got));
    assert.deepEqual(got.files, ["attachments/poster.jpg"]);
    const poster = await tasks.file(WORKER, { lease: got.lease, path: "attachments/poster.jpg" });
    assert.deepEqual({ path: poster.path, bytes: poster.bytes }, { path: "attachments/poster.jpg", bytes: 64 }, "the launcher's own file");
    await tasks.submit(WORKER, { lease: got.lease, answer: { said: "on the board" }, attachments: [{ name: "shot.jpg", mediaType: "image/jpeg", data: jpeg(2).toString("base64") }] });

    // The launcher reads the worker's photo, declared by the run's output.
    const done = await view("photos", r.runId, r.token, 10);
    assert.equal(done.status, "success", JSON.stringify(done.error));
    assert.equal(done.charged, 1.2);
    const photo = done.output.answers[0].photo as { path: string; name: string };
    assert.equal(done.output.answers[0].said, "on the board");
    assert.match(photo.path, /^tasks\/[^/]+\/shot\.jpg$/);
    assert.ok(!JSON.stringify(done.output).includes(WORKER), "never who answered");
    const read = (path: string) => strut.app.request(`/public/workflows/photos/runs/${r.runId}/files/${path}?t=${encodeURIComponent(r.token)}`);
    const shot = await read(photo.path);
    assert.equal(shot.status, 200, await shot.clone().text());
    assert.deepEqual(Buffer.from(await shot.arrayBuffer()), jpeg(2));
    assert.equal((await read("attachments/poster.jpg")).status, 404, "only what the output declares");
  });

  it("a free public run still asks nobody", async () => {
    // A closure the save cannot read (a subflow the input names) reaches `human` in a free run.
    const any = `name: any\ninput:\n  inner: { type: string, default: errand }\nsteps:\n  - id: run\n    type: subflow\n    config:\n      workflow: "{{ input.inner }}"\n      input:\n        budget_usd: 1\n`;
    const { tasks, launch, until } = await boot({ runnable: [{ kind: "workflow", name: "any", dailyCapUsd: 5 }], workflows: { any } });
    const res = await launch("any", {});
    assert.equal(res.status, 202, await res.clone().text());
    const { runId } = (await res.json()) as { runId: string };
    const failed = await until("any", runId, "error");
    assert.match(failed.error!.message, /park_refused: a free public run cannot wait/);
    assert.deepEqual(await tasks.list(), []);
  });
});
