/**
 * The policy layer + tick loop (plans/automations.md §4–§6), over the real
 * file workspace + an in-memory run store, with an injected clock and manual
 * ticks — no timers.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type { Flow, RunSummary } from "./core.js";
import { FileRunStore, MemoryRunStore } from "./store.js";
import { MemorySecretStore } from "./secret-store.js";
import { FileWorkspaceStore } from "./workspace.js";
import { createAutomations, type Automations } from "./scheduler.js";
import { automationCallbackSecret } from "./automations.js";
import { buildTools } from "./ai/tools.js";
import { z } from "zod";

const WF = "digest";
const steps = [{ id: "a", type: "log", config: { message: "{{ input.since_id || 'none' }}" } }];
const daily = { every: "day", at: ["09:00"], tz: "UTC" };

interface Launch {
  workflow: string;
  input: Record<string, unknown>;
  automation: { id: string };
  callback?: { url: string };
  principal?: string;
  runId: string;
  /** What the scheduler asked to be told when the run ends. */
  onEnd?: (run: { status: string; output?: unknown }) => void;
}

describe("automations: policy layer + scheduler", () => {
  let dir: string;
  let ws: FileWorkspaceStore;
  let store: MemoryRunStore;
  let now: Date;
  let launches: Launch[];
  let inFlight: Set<string>;
  let autos: Automations;
  let secrets: MemorySecretStore;
  /** Who holds a secret as their own, by its name: `each`'s people. */
  let held: Record<string, string[]>;

  /** Settle a launched run the way the runner would. */
  const settle = async (l: Launch, status: RunSummary["status"], output?: unknown) => {
    inFlight.delete(l.runId);
    await store.finalize(l.workflow, l.runId, {
      runId: l.runId,
      workflow: l.workflow,
      startedAt: now.toISOString(),
      finishedAt: now.toISOString(),
      durationMs: 1,
      status,
      input: l.input,
      ...(output !== undefined ? { output } : {}),
      automation: l.automation,
      ...(l.principal ? { principal: l.principal } : {}),
    });
    l.onEnd?.({ status, ...(output !== undefined ? { output } : {}) });
  };

  const make = () =>
    createAutomations({
      workspace: ws,
      store,
      secrets,
      now: () => now,
      isInFlight: (_wf, runId) => inFlight.has(runId),
      holders: async (secret) => held[secret] ?? [],
      launch: (flow: Flow, input, automation, callback, principal, onEnd) => {
        // Run ids sort by start time, like generateRunId's.
        const runId = `${now.getTime()}-${launches.length}`;
        launches.push({ workflow: flow.name, input, automation, runId, ...(callback ? { callback } : {}), ...(principal ? { principal } : {}), ...(onEnd ? { onEnd } : {}) });
        inFlight.add(runId);
        void store.append(flow.name, runId, { ts: now.toISOString(), runId, path: flow.name, type: "run.start", input, origin: "schedule", automation, ...(principal ? { principal } : {}) });
        return runId;
      },
    });

  beforeEach(async () => {
    dir = join(tmpdir(), `strut-autos-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    ws = new FileWorkspaceStore(dir);
    await ws.publishWorkflow(WF, "v1", { steps });
    store = new MemoryRunStore();
    now = new Date("2026-09-20T08:00:00Z");
    launches = [];
    inFlight = new Set();
    secrets = new MemorySecretStore();
    held = {};
    autos = make();
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const created = async (draft: Record<string, unknown>, workflow = WF) => {
    const r = await autos.create(workflow, draft);
    assert.ok("ok" in r, JSON.stringify(r));
    return r;
  };

  it("create: validates, stores on the workflow's metadata, and returns summary + next fires", async () => {
    const r = await created({ name: "Morning", trigger: daily, input: { since_id: "{{ last.output.newest_id }}" } });
    assert.match(r.automation.id, /^a-[0-9a-f]{8}$/);
    assert.equal(r.automation.summary, "Every day at 9:00 AM (UTC)");
    assert.deepEqual(r.next.slice(0, 2), ["2026-09-20T09:00:00.000Z", "2026-09-21T09:00:00.000Z"]);
    assert.equal(r.next.length, 5);
    const meta = await ws.getWorkflowMetadata(WF);
    assert.deepEqual(meta?.automations, [{ id: r.automation.id, name: "Morning", enabled: true, trigger: { type: "schedule", ...daily }, input: { since_id: "{{ last.output.newest_id }}" } }]);
    assert.equal(meta?.active, "v1", "no workflow version is published");
  });

  it("create/update refuse bad drafts with a message naming the problem", async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ name: "x", trigger: { every: "month", day: 29, at: ["09:00"] } }, /trigger/],
      [{ name: "x", trigger: { every: "day", at: ["09:00"], tz: "Nowhere/Land" } }, /IANA/],
      [{ name: "x", trigger: daily, input: { url: "{{ input.url }}" } }, /reads "input"/],
      [{ trigger: daily }, /name/],
    ];
    for (const [draft, want] of cases) {
      const r = await autos.create(WF, draft);
      assert.ok("error" in r && want.test(r.error), JSON.stringify(r));
    }
    assert.match(((await autos.create("nope", { name: "x", trigger: daily })) as { error: string }).error, /not found/);
    assert.deepEqual(await autos.list(WF), [], "nothing was stored");
  });

  it("update keeps the id, patches only what is given, and keeps an interval's anchor", async () => {
    const r = await created({ name: "Poll", trigger: { every: "interval", minutes: 30, tz: "UTC" } });
    const anchor = (r.automation.trigger as { anchor: string }).anchor;
    assert.equal(anchor, "2026-09-20T08:00:00.000Z");
    now = new Date("2026-09-20T08:10:00Z");
    const u = await autos.update(WF, r.automation.id, { name: "Poll faster", trigger: { every: "interval", minutes: 15, tz: "UTC" } });
    assert.ok("ok" in u);
    assert.equal(u.automation.id, r.automation.id);
    assert.equal(u.automation.name, "Poll faster");
    assert.equal((u.automation.trigger as { anchor: string }).anchor, anchor, "the rhythm is not restarted by an edit");
    assert.equal(u.automation.nextRunAt, "2026-09-20T08:15:00.000Z");
    assert.match(((await autos.update(WF, "a-missing", { name: "y" })) as { error: string }).error, /not found/);
  });

  it("callback: its URL in the secret store, its origin on the record, handed to every launch; kept by an edit, cleared by null", async () => {
    const url = "http://127.0.0.1:9911/run-end?sig=s3cret";
    const r = await created({ name: "Hive post", trigger: daily, callback: { url } });
    assert.deepEqual(r.automation.callback, { origin: "http://127.0.0.1:9911" });
    assert.ok(!JSON.stringify(await autos.list(WF)).includes("s3cret"), "the URL is never served");
    assert.ok(!JSON.stringify(await ws.getWorkflowMetadata(WF)).includes("s3cret"), "nor kept in the metadata");
    assert.equal(await secrets.get(automationCallbackSecret(r.automation.id)), url);

    const fired = await autos.fire(WF, r.automation.id);
    assert.ok("ok" in fired);
    assert.deepEqual(launches.at(-1)?.callback, { url });

    const renamed = await autos.update(WF, r.automation.id, { name: "Hive post at 13:03" });
    assert.ok("ok" in renamed && renamed.automation.callback?.origin === "http://127.0.0.1:9911");
    const cleared = await autos.update(WF, r.automation.id, { callback: null });
    assert.ok("ok" in cleared && !("callback" in cleared.automation));
    assert.deepEqual(await secrets.list(), [], "the secret went with it");
    assert.ok(!("callback" in (await ws.getWorkflowMetadata(WF))!.automations![0]!));
    await settle(launches.at(-1)!, "success");
    await autos.fire(WF, r.automation.id);
    assert.equal(launches.at(-1)?.callback, undefined);

    for (const bad of [{ url: "ftp://x" }, { url: "not a url" }, { url: "" }]) {
      const refused = await autos.create(WF, { name: "x", trigger: daily, callback: bad });
      assert.ok("error" in refused && /callback\.url/.test(refused.error), JSON.stringify(refused));
    }

    // Removing the automation, or forgetting the workflow, deletes the secret.
    const again = await created({ name: "Again", trigger: daily, callback: { url } });
    await created({ name: "Other", trigger: daily, callback: { url } });
    assert.equal((await secrets.list()).length, 2);
    await autos.remove(WF, again.automation.id);
    assert.equal((await secrets.list()).length, 1);
    await autos.forget(WF);
    assert.deepEqual(await secrets.list(), []);
  });

  it("without a secret store an automation takes no callback", async () => {
    const bare = createAutomations({ workspace: ws, store, now: () => now, isInFlight: () => false, launch: () => "r" });
    const refused = await bare.create(WF, { name: "x", trigger: daily, callback: { url: "http://127.0.0.1:1/x" } });
    assert.ok("error" in refused && /no secret store/.test(refused.error));
  });

  it("an automation without a callback launches without one, as before", async () => {
    const r = await created({ name: "Morning", trigger: daily });
    assert.ok(!("callback" in r.automation));
    await autos.fire(WF, r.automation.id);
    assert.ok(!("callback" in launches.at(-1)!));
  });

  it("preview writes nothing", async () => {
    const p = autos.preview({ every: "week", on: ["mon"], at: ["09:00"], tz: "UTC" });
    assert.ok("ok" in p);
    assert.equal(p.summary, "Mon at 9:00 AM (UTC)");
    assert.equal(p.next[0], "2026-09-21T09:00:00.000Z");
    assert.ok("error" in autos.preview({ every: "cron", expr: "* * * * *" }));
  });

  it("tick fires what is due — once — stamped, and never an instant already past at boot", async () => {
    await created({ name: "Morning", trigger: daily });
    await autos.tick(); // 08:00 — not due
    assert.equal(launches.length, 0);
    now = new Date("2026-09-20T09:00:05Z");
    await autos.tick();
    await autos.tick();
    assert.equal(launches.length, 1, "advanced before launching: a second tick does not re-fire");
    assert.equal(launches[0]!.workflow, WF);
    assert.equal((await autos.list(WF))[0]!.nextRunAt, "2026-09-21T09:00:00.000Z");

    // A fresh process at 09:30 computes from NOW: the 09:00 fire it never
    // saw is skipped, not replayed.
    await settle(launches[0]!, "success");
    launches.length = 0;
    now = new Date("2026-09-20T09:30:00Z");
    autos = make();
    await autos.tick();
    assert.equal(launches.length, 0);
  });

  it("a run that ends well with `again: true` is due at the next tick, each time it says so; any other end waits for the schedule", async () => {
    const hourly = { every: "interval", minutes: 60, anchor: "2026-09-20T09:00:00Z", tz: "UTC" };
    const r = await created({ name: "Catch up", trigger: hourly });
    const next = async () => (await autos.list(WF))[0]!.nextRunAt;
    const tickAt = async (iso: string) => {
      now = new Date(iso);
      await autos.tick();
      return launches.length;
    };
    assert.equal(await tickAt("2026-09-20T09:00:01Z"), 1);
    assert.equal(await next(), "2026-09-20T10:00:00.000Z");
    // It has more to do: fifteen seconds on, not at ten.
    await settle(launches[0]!, "success", { again: true });
    assert.equal(await tickAt("2026-09-20T09:00:16Z"), 2);
    assert.equal(await next(), "2026-09-20T10:00:00.000Z", "and its own times are as they were");
    await settle(launches[1]!, "success", { again: true });
    assert.equal(await tickAt("2026-09-20T09:00:31Z"), 3);
    // Told a moment before the run is out of flight: that fire waits a tick, it is not lost.
    launches[2]!.onEnd!({ status: "success", output: { again: true } });
    assert.equal(await tickAt("2026-09-20T09:00:46Z"), 3);
    launches[2]!.onEnd = undefined;
    await settle(launches[2]!, "success", { again: true });
    assert.equal(await tickAt("2026-09-20T09:01:01Z"), 4);
    launches.splice(2, 1);
    // Done, or failed, or only something that looks like it: the schedule's next time.
    await settle(launches[2]!, "success", { again: false, more: true });
    assert.equal(await tickAt("2026-09-20T09:01:16Z"), 3);
    assert.equal(await tickAt("2026-09-20T10:00:01Z"), 4);
    await settle(launches[3]!, "error", { again: true });
    assert.equal(await tickAt("2026-09-20T10:00:16Z"), 4);
    assert.equal(await tickAt("2026-09-20T11:00:01Z"), 5);
    // Paused meanwhile: it stays paused.
    await autos.update(WF, r.automation.id, { enabled: false });
    await settle(launches[4]!, "success", { again: true });
    assert.equal(await tickAt("2026-09-20T11:00:16Z"), 5);
    assert.equal(await next(), null);
  });

  it("a fire due between boot and the first tick is late, not lost", async () => {
    await created({ name: "Morning", trigger: daily });
    now = new Date("2026-09-20T08:59:50Z");
    autos = make(); // boots 10 s before the fire; its first tick lands after it
    now = new Date("2026-09-20T09:00:05Z");
    await autos.tick();
    assert.equal(launches.length, 1);
    assert.equal(launches[0]!.input && (await autos.list(WF))[0]!.nextRunAt, "2026-09-21T09:00:00.000Z");
  });

  it("a paused automation never fires; resuming schedules it from now", async () => {
    const r = await created({ name: "Morning", trigger: daily, enabled: false });
    assert.equal(r.automation.nextRunAt, null);
    now = new Date("2026-09-20T09:00:05Z");
    await autos.tick();
    assert.equal(launches.length, 0);
    const u = await autos.update(WF, r.automation.id, { enabled: true });
    assert.ok("ok" in u);
    assert.equal(u.automation.nextRunAt, "2026-09-21T09:00:00.000Z");
  });

  it("an edit to ANOTHER automation does not swallow a fire that is already due", async () => {
    await created({ name: "Morning", trigger: daily });
    const other = await created({ name: "Evening", trigger: { every: "day", at: ["18:00"], tz: "UTC" } });
    await autos.tick(); // load entries at 08:00
    now = new Date("2026-09-20T09:00:05Z");
    await autos.update(WF, other.automation.id, { name: "Evening digest" }); // before the tick
    await autos.tick();
    assert.deepEqual(launches.map((l) => l.workflow), [WF]);
  });

  it("dynamic inputs: `last` is the last SUCCESS; a failure does not advance the cursor", async () => {
    const r = await created({ name: "Poll", trigger: { every: "interval", minutes: 60, anchor: "2026-09-20T09:00:00Z", tz: "UTC" }, input: { since_id: "{{ last.output.newest_id }}", day: "{{ today }}" } });
    const fireAt = async (iso: string) => {
      now = new Date(iso);
      await autos.tick();
      return launches[launches.length - 1]!;
    };
    const first = await fireAt("2026-09-20T09:00:01Z");
    assert.deepEqual(first.input, { day: "2026-09-20" }, "first fire: undefined cursor key dropped");
    await settle(first, "success", { newest_id: "100" });

    const second = await fireAt("2026-09-20T10:00:01Z");
    assert.deepEqual(second.input, { since_id: "100", day: "2026-09-20" });
    await settle(second, "error");

    const third = await fireAt("2026-09-20T11:00:01Z");
    assert.equal(third.input["since_id"], "100", "the failed run did not move the cursor");
    await settle(third, "success", { newest_id: "250" });

    // A manual run of the same workflow carries no stamp and is ignored.
    await store.finalize(WF, "9999999999999-manual", { runId: "9999999999999-manual", workflow: WF, startedAt: "s", finishedAt: "f", durationMs: 1, status: "success", input: {}, output: { newest_id: "MANUAL" } });
    const fourth = await fireAt("2026-09-20T12:00:01Z");
    assert.equal(fourth.input["since_id"], "250");

    const [view] = await autos.list(WF);
    assert.equal(view!.id, r.automation.id);
    assert.deepEqual([view!.lastRun?.runId, view!.lastRun?.status, view!.running], [fourth.runId, "running", true]);
  });

  it("a fired run is its automation's, in flight, before its run.start is written", async () => {
    // The real launch: the callback is kept beside the log (creating the
    // run's folder) before run.start is appended, and `fire` answers first.
    const files = new FileRunStore(dir);
    let kept: Promise<void> | undefined;
    let start: (() => Promise<void>) | undefined;
    const late = createAutomations({
      workspace: ws,
      store: files,
      secrets,
      now: () => now,
      isInFlight: (_wf, runId) => inFlight.has(runId),
      launch: (flow: Flow, input, automation, callback) => {
        const runId = `${now.getTime()}-late`;
        inFlight.add(runId);
        kept = files.setRunCallback(flow.name, runId, callback!.url);
        start = () => files.append(flow.name, runId, { ts: now.toISOString(), runId, path: flow.name, type: "run.start", input, origin: "schedule", automation });
        return runId;
      },
    });
    const r = await late.create(WF, { name: "Run now", trigger: daily, callback: { url: "http://127.0.0.1:9911/run-end" } });
    assert.ok("ok" in r);
    const fired = await late.fire(WF, r.automation.id);
    assert.ok("ok" in fired);
    const running = async () => {
      const [view] = await late.list(WF);
      return [view!.lastRun?.runId, view!.lastRun?.status, view!.running];
    };
    // Read in the gap: the run's folder is there, its run.start is not.
    await kept;
    assert.deepEqual(await running(), [fired.runId, "running", true]);
    const again = await late.fire(WF, r.automation.id);
    assert.ok("error" in again && again.error.startsWith("skipped:"), "the overlap rule holds in the gap");
    await start!();
    assert.deepEqual(await running(), [fired.runId, "running", true]);
  });

  it("two fires at once launch one run", async () => {
    const r = await created({ name: "Twice", trigger: daily });
    const [a, b] = await Promise.all([autos.fire(WF, r.automation.id), autos.fire(WF, r.automation.id)]);
    assert.equal(launches.length, 1);
    assert.ok([a, b].some((x) => "ok" in x) && [a, b].some((x) => "error" in x && x.error.startsWith("skipped:")));
  });

  it("two automations on one workflow keep separate cursors", async () => {
    const a = await created({ name: "A", trigger: daily, input: { account: "a", since_id: "{{ last.output.newest_id }}" } });
    const b = await created({ name: "B", trigger: daily, input: { account: "b", since_id: "{{ last.output.newest_id }}" } });
    now = new Date("2026-09-20T09:00:01Z");
    await autos.tick();
    assert.equal(launches.length, 2);
    await settle(launches.find((l) => l.automation.id === a.automation.id)!, "success", { newest_id: "A1" });
    await settle(launches.find((l) => l.automation.id === b.automation.id)!, "success", { newest_id: "B1" });
    now = new Date("2026-09-21T09:00:01Z");
    await autos.tick();
    assert.deepEqual(
      launches.slice(2).map((l) => [l.input["account"], l.input["since_id"]]).sort(),
      [["a", "A1"], ["b", "B1"]],
    );
  });

  it("the one overlap rule: a fire is skipped while the previous run is in flight — even across a restart", async () => {
    const r = await created({ name: "Poll", trigger: { every: "interval", minutes: 60, anchor: "2026-09-20T09:00:00Z", tz: "UTC" } });
    now = new Date("2026-09-20T09:00:01Z");
    await autos.tick();
    assert.equal(launches.length, 1);

    autos = make(); // a restart: the rule reads the run store, not memory
    now = new Date("2026-09-20T09:30:00Z");
    await autos.tick(); // loads entries
    now = new Date("2026-09-20T10:00:01Z");
    await autos.tick();
    assert.equal(launches.length, 1, "skipped");
    const manual = await autos.fire(WF, r.automation.id);
    assert.ok("error" in manual && /in flight/.test(manual.error), "Run now obeys the same rule");

    await settle(launches[0]!, "success");
    now = new Date("2026-09-20T11:00:01Z");
    await autos.tick();
    assert.equal(launches.length, 2, "fires again once the run settles");
  });

  // ── A schedule for each person (`each`) ──────────────────────────────────

  /** A package's schedule on WF that runs for each person holding MAIL_TOKEN. */
  const eachPerson = async (input: Record<string, unknown> = { since: "{{ last.output.cursor }}" }) => {
    const sync = await autos.syncPackageSchedules([
      { package: "acme/mail", name: "reply", workflow: WF, trigger: { type: "schedule", every: "interval", minutes: 5, anchor: "2026-09-20T08:00:00Z", tz: "UTC" }, input, each: "MAIL_TOKEN" },
    ]);
    assert.deepEqual(sync.made, [`${WF}: reply`]);
    const [view] = await autos.list(WF);
    return view!;
  };
  /** Each launch since `from`, as [person, input.since]. */
  const ran = (from: number) => launches.slice(from).map((l) => [l.principal, l.input["since"]]);

  it("each: one run for each person who holds the secret, as that person; nobody holding launches nothing and is no error", async () => {
    const a = await eachPerson();
    assert.equal(a.each, "MAIL_TOKEN");
    assert.deepEqual([a.people, a.runsAs, a.nobodyToRunAs], [0, undefined, undefined], "not the owner's, and nobody is no error");

    const none = await autos.fire(WF, a.id);
    assert.deepEqual(none, { ok: true, runIds: [] });
    now = new Date("2026-09-20T08:05:01Z");
    await autos.tick();
    assert.equal(launches.length, 0);
    assert.equal((await autos.list(WF))[0]!.lastFireError, undefined);

    held["MAIL_TOKEN"] = ["alice", "bob"];
    held["OTHER_TOKEN"] = ["carol"];
    assert.equal((await autos.list(WF))[0]!.people, 2);
    now = new Date("2026-09-20T08:10:01Z");
    await autos.tick();
    assert.deepEqual(launches.map((l) => [l.principal, l.automation.id]), [["alice", a.id], ["bob", a.id]]);

    // An admin's on and off covers the whole schedule.
    for (const l of launches) await settle(l, "success");
    assert.ok("ok" in (await autos.update(WF, a.id, { enabled: false })));
    now = new Date("2026-09-20T08:15:01Z");
    await autos.tick();
    assert.equal(launches.length, 2, "paused: nobody's run");
    const back = await autos.update(WF, a.id, { enabled: true });
    assert.ok("ok" in back && back.automation.each === "MAIL_TOKEN", "a pause keeps it a schedule for each person");
  });

  it("each: every person's `last` is their own, and a person whose run is still going is skipped while the others run", async () => {
    const a = await eachPerson();
    held["MAIL_TOKEN"] = ["alice", "bob"];
    const fire = async () => {
      const from = launches.length;
      const r = await autos.fire(WF, a.id);
      return { r, from };
    };

    const first = await fire();
    assert.deepEqual(ran(first.from), [["alice", undefined], ["bob", undefined]], "a first run has no cursor");
    const [alice1, bob1] = launches.slice(first.from);
    await settle(alice1!, "success", { cursor: "A1" });
    await settle(bob1!, "success", { cursor: "B1" });

    const second = await fire();
    assert.deepEqual(ran(second.from), [["alice", "A1"], ["bob", "B1"]]);
    const [alice2] = launches.slice(second.from);
    await settle(alice2!, "error"); // bob's run is still going

    const third = await fire();
    assert.ok("ok" in third.r && "runIds" in third.r && third.r.runIds.length === 1);
    assert.deepEqual(ran(third.from), [["alice", "A1"]], "bob skipped; alice's failure did not move her cursor");

    // The skip is read from the run store: it holds across a restart.
    autos = make();
    const all = await fire();
    assert.ok("error" in all.r && all.r.error.startsWith("skipped:"), "everyone's run is still going");
    assert.equal(launches.length, all.from);

    await settle(launches[third.from]!, "success", { cursor: "A3" });
    await settle(launches[second.from + 1]!, "success", { cursor: "B2" });
    held["MAIL_TOKEN"] = ["alice", "bob", "carol"];
    const fourth = await fire();
    assert.deepEqual(ran(fourth.from), [["alice", "A3"], ["bob", "B2"], ["carol", undefined]]);
    const [view] = await autos.list(WF);
    assert.deepEqual([view!.people, view!.running], [3, true]);
  });

  it("Run now fires off-schedule without moving the schedule, even when paused", async () => {
    const r = await created({ name: "Morning", trigger: daily, input: { at: "{{ now }}" }, enabled: false });
    now = new Date("2026-09-20T08:20:00Z");
    const fired = await autos.fire(WF, r.automation.id);
    assert.ok("ok" in fired);
    assert.deepEqual(launches[0]!.input, { at: "2026-09-20T08:20:00.000Z" });
    assert.match(((await autos.fire(WF, "a-missing")) as { error: string }).error, /not found/);
  });

  it("an input that cannot resolve launches nothing and surfaces lastFireError", async () => {
    const r = await created({ name: "Bad", trigger: daily, input: { x: "{{ last.output.a.b }}" } });
    now = new Date("2026-09-20T09:00:01Z");
    await autos.tick();
    assert.equal(launches.length, 0);
    const [view] = await autos.list(WF);
    assert.match(view!.lastFireError ?? "", /Cannot access property/);
    const fixed = await autos.update(WF, r.automation.id, { input: {} });
    assert.ok("ok" in fixed);
    assert.equal(fixed.automation.lastFireError, undefined, "an edit clears it");
  });

  it("a `once` fires once and then has no next run", async () => {
    await created({ name: "Launch", trigger: { every: "once", at: "2026-09-20T09:00", tz: "UTC" } });
    now = new Date("2026-09-20T09:00:01Z");
    await autos.tick();
    now = new Date("2026-09-21T09:00:01Z");
    await autos.tick();
    assert.equal(launches.length, 1);
    assert.equal((await autos.list(WF))[0]!.nextRunAt, null);
  });

  it("remove deletes the record and its schedule; list() spans workflows", async () => {
    await ws.publishWorkflow("other", "v1", { steps });
    const a = await created({ name: "A", trigger: daily });
    await created({ name: "B", trigger: daily }, "other");
    assert.deepEqual((await autos.list()).map((v) => [v.workflow, v.name]).sort(), [[WF, "A"], ["other", "B"]]);
    await autos.tick();
    assert.deepEqual(await autos.remove(WF, a.automation.id), { ok: true, id: a.automation.id });
    assert.ok("error" in (await autos.remove(WF, a.automation.id)));
    assert.equal((await ws.getWorkflowMetadata(WF))?.automations, undefined);
    now = new Date("2026-09-20T09:00:01Z");
    await autos.tick();
    assert.deepEqual(launches.map((l) => l.workflow), ["other"]);
  });

  it("chat tools: offered only when wired; set_automation creates, edits and pauses through the same policy layer", async () => {
    const base = { workspace: ws, registry: {} as any, store, getRegistry: async () => ({}) as any };
    assert.equal("set_automation" in buildTools(base), false);
    const tools = buildTools({ ...base, automations: autos }) as any;

    // What the MODEL sees must convert: a discriminated union with refinements.
    const schema = z.toJSONSchema(tools.set_automation.inputSchema, { io: "input" }) as any;
    assert.ok(schema.properties.trigger, "the trigger grammar is in the tool's input schema");

    const made = await tools.set_automation.execute({ workflow: WF, name: "Morning", trigger: { every: "week", on: ["mon"], at: ["09:00"], tz: "UTC" }, input: { since: "{{ last.startedAt }}" } });
    assert.equal(made.ok, true);
    assert.equal(made.automation.summary, "Mon at 9:00 AM (UTC)");
    assert.equal(made.next[0], "2026-09-21T09:00:00.000Z");

    const paused = await tools.set_automation.execute({ workflow: WF, id: made.automation.id, enabled: false });
    assert.deepEqual([paused.automation.enabled, paused.automation.name, paused.automation.nextRunAt], [false, "Morning", null]);
    assert.match((await tools.set_automation.execute({ workflow: WF, trigger: daily })).error, /name/, "creating needs a name");
    assert.match((await tools.set_automation.execute({ workflow: WF, name: "x", trigger: daily, input: { u: "{{ input.u }}" } })).error, /reads "input"/);

    assert.deepEqual((await tools.list_automations.execute({})).automations.map((a: any) => a.id), [made.automation.id]);
    assert.deepEqual(await tools.delete_automation.execute({ workflow: WF, id: made.automation.id }), { ok: true, id: made.automation.id });
    assert.deepEqual((await tools.list_automations.execute({ workflow: WF })).automations, []);
    assert.equal((await ws.getWorkflowMetadata(WF))?.active, "v1", "no version was ever published");
  });

  it("start() is unref'd and idempotent; stop() ends it", () => {
    autos.start();
    autos.start();
    autos.stop();
    autos.stop();
  });
});
