import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createTasks,
  memoryTaskStores,
  openTaskStores,
  tasksPath,
  TaskError,
  type TaskErrorCode,
  type TasksService,
  type TaskTypeInput,
  type WorkerTask,
} from "./tasks.js";
import {
  accumulateActivity,
  computeScheduleSessionPay,
  normalizePaySchedule,
  payScheduleMaxMsat,
  payScheduleMaxSats,
  scheduleLeaseKey,
  type PaySchedule,
} from "./pay-schedule.js";
import { mergeType, typeCard } from "./set-type.js";
import { createChannels, type Channels } from "../channels.js";
import { MemoryLedgerStore } from "../payments/ledger-memory.js";
import { SqliteLedgerStore } from "../payments/ledger-sqlite.js";
import { RunController } from "../run-control.js";

/**
 * 3-part variable task pay schedule (`paySchedule`) & mid-incident handoff accounting:
 * - startSats + minInspectSec (default 10s) prevents click-and-close farming
 * - perMinuteSats + maxMinutes from server-measured channel heartbeats/commands
 * - bonusSats credited only on verdict: "ok" (at most once per task)
 * - handoff-safe settlement on skip (with handoffNote) and lease expiry, rotating epoch
 * - limits.budgetSats enforced against worst-case cap per lease
 * - task/set-type approval card & Workers views (task/me, task/history, staff/tasks, report)
 */

const T0 = Date.parse("2026-12-04T12:00:00Z");
const SEC = 1_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const SAT = 1000;
const TYPE = "mower-rescue";
const WORKFLOW = "mower-rescue";
const APP = "mower-cockpit";
const ANSWER_SCHEMA = {
  type: "object",
  required: ["outcome", "estopTriggered"],
  properties: {
    outcome: { type: "string", enum: ["freed", "needs_field_tech", "aborted"] },
    estopTriggered: { type: "boolean" },
    note: { type: "string", maxLength: 1000 },
  },
};

const MOWER_SCHEDULE: PaySchedule = {
  startSats: 1000,
  minInspectSec: 10,
  perMinuteSats: 100,
  maxMinutes: 10,
  bonusSats: 1000,
};

const refused = (code: TaskErrorCode, re?: RegExp) => (e: unknown) =>
  e instanceof TaskError && e.code === code && (!re || re.test(e.message));

describe("pay-schedule pure helpers", () => {
  it("computes worst-case cap, session pay, minInspectSec threshold, and maxMinutes cap", () => {
    assert.equal(payScheduleMaxSats(MOWER_SCHEDULE), 3000);
    assert.equal(payScheduleMaxMsat(MOWER_SCHEDULE), 3_000_000);

    // Below minInspectSec (9s): 0 start fee, 9s of per-minute pay (15 sats = 15,000 msat).
    assert.deepEqual(computeScheduleSessionPay(MOWER_SCHEDULE, 9 * SEC), { startMsat: 0, timeMsat: 15_000 });
    // At minInspectSec (10s): start fee earned + 10s of per-minute pay.
    const at10 = computeScheduleSessionPay(MOWER_SCHEDULE, 10 * SEC);
    assert.equal(at10.startMsat, 1_000_000);
    assert.equal(at10.timeMsat, Math.round((10 / 60) * 100 * 1000));
    // 3 minutes active: 1000 start + 300 time.
    assert.deepEqual(computeScheduleSessionPay(MOWER_SCHEDULE, 3 * MIN), { startMsat: 1_000_000, timeMsat: 300_000 });
    // 15 minutes active with maxMinutes=10: capped at 10 * 100 = 1000 sats time pay.
    assert.deepEqual(computeScheduleSessionPay(MOWER_SCHEDULE, 15 * MIN), { startMsat: 1_000_000, timeMsat: 1_000_000 });
  });

  it("accumulates activity with gap capping so idle/disconnected time is never credited", () => {
    let state: { activeMs: number; lastActivityAt: number | undefined } = { activeMs: 0, lastActivityAt: undefined };
    // Heartbeats every 5s for 15s (3 gaps of 5s <= 15s cap => 15s active).
    for (let i = 0; i <= 3; i++) {
      state = accumulateActivity(state.activeMs, state.lastActivityAt, T0 + i * 5 * SEC, 15 * SEC);
    }
    assert.equal(state.activeMs, 15 * SEC);
    // 60s disconnect gap (> 15s cap): NOT credited.
    state = accumulateActivity(state.activeMs, state.lastActivityAt, T0 + 75 * SEC, 15 * SEC);
    assert.equal(state.activeMs, 15 * SEC);
    // Another 5s active heartbeat: credited.
    state = accumulateActivity(state.activeMs, state.lastActivityAt, T0 + 80 * SEC, 15 * SEC);
    assert.equal(state.activeMs, 20 * SEC);
  });

  it("validates paySchedule inputs cleanly", () => {
    assert.equal(normalizePaySchedule(null, 1_000_000), undefined);
    assert.equal(normalizePaySchedule({ startSats: 0, perMinuteSats: 0, maxMinutes: 0, bonusSats: 0 }, 1_000_000), undefined);
    assert.deepEqual(normalizePaySchedule({ startSats: 500, bonusSats: 500 }, 1_000_000), {
      startSats: 500,
      minInspectSec: 10,
      perMinuteSats: 0,
      maxMinutes: 0,
      bonusSats: 500,
    });
    assert.throws(() => normalizePaySchedule({ perMinuteSats: 100, maxMinutes: 0 }, 1_000_000), /maxMinutes must be greater than 0/);
    assert.throws(() => normalizePaySchedule({ startSats: -1 }, 1_000_000), /startSats/);
    assert.throws(() => normalizePaySchedule({ unknown: 1 }, 1_000_000), /not unknown/);
  });
});

describe("task/set-type approval card & merge for paySchedule", () => {
  it("renders 3-part breakdown in sats and USD and flags raises as danger", () => {
    // At $100,000 / BTC: 1,000 sats = $1.00, 100 sats = $0.10, max 3,000 sats = $3.00.
    const card = typeCard(
      {
        name: TYPE,
        app: APP,
        answer: ANSWER_SCHEMA,
        open: false,
        paySchedule: MOWER_SCHEDULE,
        limits: { budgetSats: 30_000 },
      },
      { usdPerBtc: 100_000 },
    );
    const payField = card.fields.find((f) => f.label === "Pay");
    assert.ok(payField, "Pay field present");
    assert.match(payField.value, /\$1\.00 \(1,000 sats\) start \(after 10s active\)/);
    assert.match(payField.value, /\$0\.10 \(100 sats\)\/min active \(capped at 10 minutes, max \$1\.00 \(1,000 sats\)\)/);
    assert.match(payField.value, /\$1\.00 \(1,000 sats\) bonus on OK/);
    assert.match(payField.value, /up to \$3\.00 \(3,000 sats\) per lease/);
    assert.equal(payField.danger, true, "new paid schedule flagged as danger");
    assert.match(card.summary, /up to \$3\.00 \(3,000 sats\) per lease/);

    // Raising bonusSats on an existing type flags danger and shows diff.
    const existing = {
      name: TYPE,
      app: APP,
      answer: ANSWER_SCHEMA,
      leaseSeconds: 600,
      withinHours: 4,
      enabled: true,
      open: false,
      paySchedule: MOWER_SCHEDULE,
      holdHours: 0,
      changedAt: T0,
    };
    const raised = typeCard(
      { name: TYPE, app: APP, paySchedule: { bonusSats: 2000 } },
      { existing, usdPerBtc: 100_000 },
    );
    const raisedPay = raised.fields.find((f) => f.label === "Pay")!;
    assert.equal(raisedPay.danger, true);
    assert.match(raisedPay.value, /up to \$4\.00 \(4,000 sats\) per lease/);
    assert.match(raised.fields.find((f) => f.label === "What changes")!.value, /pay schedule:/);

    // mergeType clears paySchedule with null.
    const cleared = mergeType(TYPE, existing, { app: APP, paySchedule: null });
    assert.equal(cleared.paySchedule, null);
  });
});

interface Rig {
  svc: TasksService;
  channels: Channels;
  clock: number;
  ledger: MemoryLedgerStore;
  rotations: Array<{ task: string; lease: string; prevEpoch: number; nextEpoch: number; reason: string }>;
}

const IMPLS = ["SQLite", "memory"] as const;

function rigFor(impl: (typeof IMPLS)[number], dir: string): Rig {
  const rig: Rig = {
    svc: undefined as never,
    channels: undefined as never,
    clock: T0,
    ledger: new MemoryLedgerStore(),
    rotations: [],
  };
  rig.channels = createChannels({ now: () => rig.clock, timers: false });
  rig.svc = createTasks({
    open: impl === "SQLite" ? () => openTaskStores({ dataDir: dir }) : async () => memoryTaskStores(),
    ...(impl === "SQLite" ? { exists: () => existsSync(tasksPath(dir)) } : {}),
    now: () => rig.clock,
    random: () => 0.5,
    ledger: async () => rig.ledger,
    ledgerIfAny: async () => rig.ledger,
    channels: rig.channels,
    onEpochRotate: (ev) => rig.rotations.push(ev),
    principal: "client",
  });
  return rig;
}

for (const impl of IMPLS) {
  describe(`3-part paySchedule & handoff accounting: ${impl}`, () => {
    let dir: string;
    let rig: Rig;
    const tasks = () => rig.svc.capability;
    const run = new RunController("r1", WORKFLOW).forUnit();

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-pay-schedule-"));
      rig = rigFor(impl, dir);
    });
    afterEach(async () => {
      rig.channels.close();
      await rig.svc.close();
      await rm(dir, { recursive: true, force: true });
    });

    const setupType = async (o: Partial<TaskTypeInput> = {}) => {
      await tasks().setType(
        TYPE,
        {
          app: APP,
          answer: ANSWER_SCHEMA,
          leaseSeconds: 600,
          withinHours: 4,
          open: false,
          holdHours: 0,
          paySchedule: MOWER_SCHEDULE,
          ...o,
        },
        "staff",
      );
      for (const w of ["ann", "bob", "carol"]) await tasks().grant(w, TYPE, "staff");
    };

    const ensureTask = async (path = "rescue-1") =>
      (await tasks().ensure({ type: TYPE, workflow: WORKFLOW, runId: "r1", path, show: { ask: "Free stuck mower" } })).task;

    const take = async (worker: string): Promise<WorkerTask> => {
      const got = await tasks().next(worker, { app: APP });
      assert.ok(!("none" in got), `${worker} expected a task`);
      return got;
    };

    /** Simulates verified server-stamped heartbeats every `stepSec` seconds for `totalSec` seconds. */
    const pulseActivity = async (leaseId: string, totalSec: number, stepSec = 5) => {
      for (let elapsed = 0; elapsed <= totalSec; elapsed += stepSec) {
        await rig.svc.recordActivity(leaseId, rig.clock);
        if (elapsed + stepSec <= totalSec) rig.clock += stepSec * SEC;
      }
    };

    it("(a) single-worker rescue pays startSats + activeMin * perMinuteSats + bonusSats on verdict: 'ok' (and channel heartbeats drive active time)", async () => {
      await setupType();
      const t = await ensureTask();

      // task/me exposes paySchedule and worst-case payMsat.
      const me = await tasks().me("ann", { app: APP });
      assert.deepEqual(me.types[0]?.paySchedule, MOWER_SCHEDULE);
      assert.equal(me.types[0]?.payMsat, 3_000 * SAT);

      const got = await take("ann");
      assert.deepEqual(got.paySchedule, MOWER_SCHEDULE);
      assert.equal(got.payMsat, 3_000 * SAT);

      // Drive active time via REAL Channels socket messages (server-stamped, never client-reported).
      const sentFrames: string[] = [];
      const appRef = { name: APP, version: "v1" };
      const channelName = `mower-${t.id}-e1`;
      rig.svc.bindChannel(got.lease, { app: appRef, channel: channelName, worker: "ann" });
      const conn = rig.channels.connect(appRef, {
        actor: "ann",
        transport: { send: (txt) => sentFrames.push(txt) },
      });
      conn.receive({ op: "join", channel: channelName });
      // Send 25 heartbeats at 5s intervals => 120s (2.0 minutes) of verified active control time.
      for (let i = 0; i <= 24; i++) {
        conn.receive({ op: "send", channel: channelName, messages: [{ key: "cmd", data: { seq: i, linear: 0.4, angular: 0 } }] });
        if (i < 24) rig.clock += 5 * SEC;
      }
      // Allow async channel observer to finish recording.
      await new Promise((r) => setTimeout(r, 20));
      conn.close(true);

      await tasks().submit("ann", { lease: got.lease, app: APP, answer: { outcome: "freed", estopTriggered: false } });

      // Before verdict: start (1000 sats) + 2 min (200 sats) = 1200 sats booked; bonus (1000 sats) pending.
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 1_200 * SAT);
      const histBefore = await tasks().history("ann", { app: APP });
      assert.equal(histBefore.items.length, 1);
      assert.equal(histBefore.items[0]?.earned?.msat, 1_200 * SAT);
      assert.equal(histBefore.items[0]?.pending?.msat, 1_000 * SAT);
      assert.deepEqual(histBefore.items[0]?.payBreakdown, {
        startMsat: 1_000 * SAT,
        timeMsat: 200 * SAT,
        bonusMsat: 0,
        activeMs: 120 * SEC,
      });

      // Workflow calls task/reply with verdict: "ok" => bonus (1000 sats) credited.
      await tasks().reply({ task: t.id, verdict: "ok", show: { note: "Mower cleared obstacle" } }, { control: run });
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 2_200 * SAT);

      // Verify idempotency: sweeping again never double-pays, and with holdHours: 0 re-reviewing is final.
      await rig.svc.sweep();
      await assert.rejects(rig.svc.review({ task: t.id, worker: "ann", verdict: "ok", by: "staff" }), refused("final"));
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 2_200 * SAT);

      // Verify history & staff task view surface the complete 3-part breakdown.
      const histAfter = await tasks().history("ann", { app: APP });
      assert.equal(histAfter.items[0]?.earned?.msat, 2_200 * SAT);
      assert.equal(histAfter.items[0]?.pending, undefined);
      assert.deepEqual(histAfter.items[0]?.payBreakdown, {
        startMsat: 1_000 * SAT,
        timeMsat: 200 * SAT,
        bonusMsat: 1_000 * SAT,
        activeMs: 120 * SEC,
      });
      const staffView = (await tasks().task(t.id))!;
      assert.equal(staffView.leases[0]?.earning?.msat, 2_200 * SAT);
      assert.deepEqual(staffView.leases[0]?.payBreakdown, {
        startMsat: 1_000 * SAT,
        timeMsat: 200 * SAT,
        bonusMsat: 1_000 * SAT,
        activeMs: 120 * SEC,
      });
    });

    it("prevents click-and-close farming when active session is under minInspectSec", async () => {
      await setupType();
      await ensureTask();
      const got = await take("ann");
      // Only 4 seconds active (< 10s minInspectSec), then hand off.
      await pulseActivity(got.lease, 4, 2);
      await tasks().skip("ann", { lease: got.lease, app: APP, handoffNote: "closed immediately" });
      // No startSats earned; only 4s of per-minute pay (round(4/60 * 100 * 1000) = 6,667 msat).
      const bal = await rig.ledger.payeeBalance("ann", { now: rig.clock });
      assert.equal(await rig.ledger.payOf(scheduleLeaseKey(got.lease, "start")), undefined);
      assert.equal(bal.totalMsat, Math.round((4 / 60) * 100 * 1000));
    });

    it("(b) unsuccessful/rejected attempt pays start + active minutes and 0 bonus", async () => {
      await setupType({ holdHours: 24 });
      const t = await ensureTask();
      const got = await take("ann");
      await pulseActivity(got.lease, 90, 5); // 1.5 minutes active => 1000 start + 150 time = 1150 sats.
      await tasks().submit("ann", { lease: got.lease, app: APP, answer: { outcome: "needs_field_tech", estopTriggered: true } });

      // Rejected by workflow via task/reply: keeps start + time, 0 bonus.
      await tasks().reply({ task: t.id, verdict: "rejected", why: "mower still stuck on curb" }, { control: run });
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 1_150 * SAT);
      assert.equal(await rig.ledger.payOf(scheduleLeaseKey(got.lease, "bonus")), undefined);

      // Even if staff later flips to ok then back to rejected inside hold, ONLY the bonus moves.
      await rig.svc.review({ task: t.id, worker: "ann", verdict: "ok", by: "staff" });
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 2_150 * SAT);
      await rig.svc.review({ task: t.id, worker: "ann", verdict: "rejected", why: "false alarm", by: "staff" });
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 1_150 * SAT);
    });

    it("(c) Worker A -> Worker B handoff pays A start+time, rotates epoch, preserves handoffNote/attempts, and pays B start+time+bonus without double-paying bonus", async () => {
      await setupType();
      const t = await ensureTask();

      // Worker A takes task (epoch 1), binds channel, works 1 minute, then hands off with handoffNote.
      const leaseA = await take("ann");
      const framesA: string[] = [];
      let deviceTerminated = false;
      const appRef = { name: APP, version: "v1" };
      const chA = `mower-${t.id}-e1`;
      rig.svc.bindChannel(leaseA.lease, { app: appRef, channel: chA, worker: "ann" });
      const connA = rig.channels.connect(appRef, {
        actor: "ann",
        transport: { send: (txt) => framesA.push(txt) },
      });
      connA.receive({ op: "join", channel: chA });
      const devA = rig.channels.connectDevice(appRef, {
        channel: chA,
        device: "mower-sim-01",
        epoch: 1,
        expiresAt: rig.clock + 600_000,
        transport: {
          send: () => {},
          terminate: () => {
            deviceTerminated = true;
          },
        },
      });
      void devA;

      await pulseActivity(leaseA.lease, 60, 5); // 1 minute active => 1000 start + 100 time = 1100 sats.
      await tasks().skip("ann", {
        lease: leaseA.lease,
        app: APP,
        reason: "lost connection",
        handoffNote: "Backed off curb, front left wheel still caught on root",
      });

      // Channel immediately revoked (operator receives error + leaves; device socket terminated) and epoch rotated 1 -> 2.
      assert.ok(
        framesA.some((f) => {
          const parsed = JSON.parse(f) as { op?: string; channel?: string; error?: string };
          return parsed.op === "error" && parsed.channel === chA && parsed.error === "handoff";
        }),
        "Worker A notified of channel revocation on handoff",
      );
      assert.equal(deviceTerminated, true, "device socket terminated on handoff epoch rotation");
      assert.equal(rig.rotations.length, 1);
      assert.deepEqual(rig.rotations[0], {
        task: t.id,
        lease: leaseA.lease,
        prevEpoch: 1,
        nextEpoch: 2,
        reason: "handoff",
      });

      // Worker A settled idempotently for start + time (1100 sats), no bonus.
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 1_100 * SAT);
      assert.equal(await rig.ledger.payOf(scheduleLeaseKey(leaseA.lease, "bonus")), undefined);
      // Worker A sees their handoff earnings in task/history.
      const histA = await tasks().history("ann", { app: APP });
      assert.equal(histA.items.length, 1);
      assert.equal(histA.items[0]?.status, "skipped");
      assert.equal(histA.items[0]?.earned?.msat, 1_100 * SAT);
      assert.deepEqual(histA.items[0]?.payBreakdown, {
        startMsat: 1_000 * SAT,
        timeMsat: 100 * SAT,
        bonusMsat: 0,
        activeMs: 60 * SEC,
      });

      // Worker B claims the reopened task: sees epoch 2, attempts 1, and handoffNote.
      const leaseB = await take("bob");
      assert.equal(leaseB.epoch, 2);
      assert.equal(leaseB.attempts, 1);
      assert.equal(leaseB.handoffNote, "Backed off curb, front left wheel still caught on root");

      // Worker B drives 2 minutes, submits, and receives verdict: "ok".
      await pulseActivity(leaseB.lease, 120, 5); // 2 minutes active => 1000 start + 200 time + 1000 bonus = 2200 sats.
      await tasks().submit("bob", { lease: leaseB.lease, app: APP, answer: { outcome: "freed", estopTriggered: false } });
      await tasks().reply({ task: t.id, verdict: "ok" }, { control: run });

      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 1_100 * SAT);
      assert.equal((await rig.ledger.payeeBalance("bob", { now: rig.clock })).totalMsat, 2_200 * SAT);

      // Total bonus rows across the entire task is strictly 1 (never double-paid).
      const allTaskEarnings = await rig.ledger.payFor([t.id]);
      const bonusRows = allTaskEarnings.filter((e) => e.lease.endsWith(":bonus"));
      assert.equal(bonusRows.length, 1);
      assert.equal(bonusRows[0]?.worker, "bob");
      assert.equal(bonusRows[0]?.msat, 1_000 * SAT);
    });

    it("settles earned start + active minutes and rotates epoch on lease expiry", async () => {
      await setupType({ leaseSeconds: 120 });
      const t = await ensureTask();
      const leaseA = await take("ann");
      let deviceRevoked = false;
      const framesA: string[] = [];
      const appRef = { name: APP, version: "v1" };
      const chA = `mower-${t.id}-e1`;
      rig.svc.bindChannel(leaseA.lease, { app: appRef, channel: chA, worker: "ann" });
      const connA = rig.channels.connect(appRef, {
        actor: "ann",
        transport: { send: (txt) => framesA.push(txt) },
      });
      connA.receive({ op: "join", channel: chA });
      rig.channels.connectDevice(appRef, {
        channel: chA,
        device: "mower-sim-01",
        epoch: 1,
        expiresAt: rig.clock + 600_000,
        transport: { send: () => {}, terminate: () => { deviceRevoked = true; } },
      });

      await pulseActivity(leaseA.lease, 30, 5); // 30s active => 1000 start + 50 time = 1050 sats.
      rig.clock += 120 * SEC; // Lease expires.
      await rig.svc.sweep();

      assert.equal(deviceRevoked, true, "expired lease device channel revoked");
      assert.ok(
        framesA.some((f) => {
          const parsed = JSON.parse(f) as { op?: string; error?: string };
          return parsed.op === "error" && parsed.error === "lease_expired";
        }),
        "expired lease operator notified of channel revocation",
      );
      assert.equal(rig.rotations.length, 1);
      assert.equal(rig.rotations[0]?.reason, "lease_expired");
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 1_050 * SAT);

      const leaseB = await take("bob");
      assert.equal(leaseB.epoch, 2);
      assert.equal(leaseB.attempts, 1);
    });

    it("(d) enforces maxMinutes cap and limits.budgetSats against worst-case cap per lease", async () => {
      // Worst-case cap per lease = 1000 + 10*100 + 1000 = 3000 sats.
      // Budget = 5000 sats: fits 1 open lease (3000), blocks a 2nd concurrent open lease (6000 > 5000).
      await setupType({ leaseSeconds: 1200, limits: { budgetSats: 5000 } });
      const t1 = await ensureTask("rescue-1");
      await ensureTask("rescue-2");

      const leaseA = await take("ann");
      // While ann holds leaseA (3000 worst-case reserved), bob cannot take rescue-2 (3000 + 3000 > 5000).
      await assert.rejects(tasks().next("bob", { app: APP }), refused("limit_reached", /used its budget/));

      // Ann works 15 minutes (> maxMinutes=10) and hands off: time pay is capped at 10 * 100 = 1000 sats!
      // Total settled for Ann = 1000 start + 1000 capped time = 2000 sats (no bonus).
      await pulseActivity(leaseA.lease, 15 * 60, 10);
      await tasks().skip("ann", { lease: leaseA.lease, app: APP, handoffNote: "timed out trying" });
      assert.equal((await rig.ledger.payeeBalance("ann", { now: rig.clock })).totalMsat, 2_000 * SAT);

      // Now spent = 2000 sats, open = 0. Worst-case for next lease = 3000 => 2000 + 3000 = 5000 <= 5000: ALLOWED!
      const leaseB = await take("bob");
      assert.equal(leaseB.attempts, 1);
      // While Bob holds leaseB (2000 spent + 3000 reserved = 5000), Carol cannot take rescue-2 (5000 + 3000 > 5000).
      await assert.rejects(tasks().next("carol", { app: APP }), refused("limit_reached", /used its budget/));

      // Bob works 1 minute and solves (verdict ok) => 1000 + 100 + 1000 = 2100 sats.
      // Total spent across type = 2000 + 2100 = 4100 sats.
      await pulseActivity(leaseB.lease, 60, 5);
      await tasks().submit("bob", { lease: leaseB.lease, app: APP, answer: { outcome: "freed", estopTriggered: false } });
      await tasks().reply({ task: t1.id, verdict: "ok" }, { control: run });

      // Spent = 4100 sats; next lease worst-case = 3000 => 4100 + 3000 = 7100 > 5000: BLOCKED!
      await assert.rejects(tasks().next("carol", { app: APP }), refused("limit_reached", /used its budget/));

      // task/report reflects spentSats = 4100, workingSats = 0, and includes paySchedule.
      const rep = await tasks().numbers({ type: TYPE });
      assert.equal(rep.length, 1);
      assert.equal(rep[0]?.spentSats, 4100);
      assert.equal(rep[0]?.workingSats, 0);
      assert.deepEqual(rep[0]?.paySchedule, MOWER_SCHEDULE);
    });

    it("refuses setting both paySats and paySchedule on the same task type", async () => {
      await assert.rejects(
        tasks().setType(TYPE, { app: APP, answer: ANSWER_SCHEMA, paySats: 100, paySchedule: MOWER_SCHEDULE }, "staff"),
        refused("bad_request", /either paySats or paySchedule/),
      );
    });
  });
}

describe("SqliteLedgerStore 3-part component pay & legacy migration", () => {
  it("books start + time + bonus rows for the same (task, worker) and migrates legacy unique(task, worker) pay tables", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-pay-schedule-sqlite-ledger-"));
    try {
      const file = join(dir, "ledger.db");
      const { DatabaseSync } = await import("node:sqlite");
      // Simulate a legacy ledger.db with `unique (task, worker)` on `pay`.
      const legacy = new DatabaseSync(file);
      legacy.exec(`
        create table pay (
          lease text primary key,
          task text not null,
          worker text not null,
          type text not null,
          msat integer not null check (msat > 0),
          at integer not null,
          releases integer not null,
          workflow text not null,
          run_id text not null,
          path text not null,
          taken_back integer,
          taken_back_why text,
          taken_back_by text,
          unique (task, worker)
        ) strict;
      `);
      legacy.prepare("insert into pay (lease, task, worker, type, msat, at, releases, workflow, run_id, path) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "legacy-l1",
        "t-old",
        "ann",
        "old-type",
        5000,
        T0,
        T0,
        "wf",
        "r0",
        "p",
      );
      legacy.close();

      // Reopen via SqliteLedgerStore: migrates pay table, keeps legacy row, and accepts 3 components for one (task, worker).
      const ledger = SqliteLedgerStore.open(file);
      try {
        assert.equal((await ledger.payOf("legacy-l1"))?.msat, 5000);
        const base = { task: "t-mower", worker: "bob", type: TYPE, at: T0, releases: T0, workflow: WORKFLOW, runId: "r1", path: "p" };
        await ledger.pay({ ...base, lease: scheduleLeaseKey("l-bob", "start"), msat: 1_000 * SAT });
        await ledger.pay({ ...base, lease: scheduleLeaseKey("l-bob", "time"), msat: 200 * SAT });
        await ledger.pay({ ...base, lease: scheduleLeaseKey("l-bob", "bonus"), msat: 1_000 * SAT });
        // Idempotent retry on same component key writes nothing.
        const dup = await ledger.pay({ ...base, lease: scheduleLeaseKey("l-bob", "bonus"), msat: 1_000 * SAT });
        assert.equal(dup.existing, true);
        // Different lease key for the SAME component on the same (task, worker) is still refused by the unique index.
        await assert.rejects(ledger.pay({ ...base, lease: scheduleLeaseKey("l-bob-2", "bonus"), msat: 1_000 * SAT }), /UNIQUE/);
        assert.equal((await ledger.payeeBalance("bob", { now: T0 })).totalMsat, 2_200 * SAT);
        assert.equal((await ledger.payFor(["t-mower"])).length, 3);
      } finally {
        await ledger.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
