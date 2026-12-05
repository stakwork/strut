import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEADMAN_TIMEOUT_MS, MowerSim, SCENARIOS, type MowerScenarioId } from "../sim/mower/src/mower-sim.js";

describe("simulated robotic lawn mower (MowerSim)", () => {
  it("spawns deterministic stuck scenarios with blades off", () => {
    for (const id of Object.keys(SCENARIOS) as MowerScenarioId[]) {
      const sim = new MowerSim({ scenario: id, now: () => 10_000 });
      const tel = sim.telemetry();
      assert.equal(tel.stuck, true, `${id} starts stuck`);
      assert.equal(tel.mode, "stuck", `${id} starts in stuck mode`);
      assert.equal(tel.bladesEngaged, false, `${id} starts with blades off`);
    }
  });

  it("moves on valid cmd, rejects stale seq and wrong actor, and enforces 500 ms dead-man's-switch", () => {
    let clock = 10_000;
    const sim = new MowerSim({ scenario: "tree_root", activeActor: "alice", now: () => clock });
    const startY = sim.getPose().y;

    // Wrong actor rejected
    assert.equal(sim.applyCommand({ seq: 1, t: clock, linear: -0.8, angular: 0 }, "bob"), false);
    assert.equal(sim.getMode(), "stuck");

    // Valid reverse command accepted
    assert.equal(sim.applyCommand({ seq: 1, t: clock, linear: -0.8, angular: 0 }, "alice"), true);
    assert.equal(sim.getMode(), "manual");

    // Stale seq rejected
    assert.equal(sim.applyCommand({ seq: 1, t: clock, linear: 0.5, angular: 0 }, "alice"), false);

    // Step 200ms -> mower backs away from tree root
    clock += 200;
    sim.step(0.2);
    assert.ok(sim.getPose().y < startY, "mower moved backward on reverse command");
    assert.equal(sim.getMode(), "manual");

    // Advance past 500 ms without a new command -> dead-man's-switch engages hold_in_place
    clock += DEADMAN_TIMEOUT_MS;
    sim.step(0.1);
    const held = sim.telemetry();
    assert.equal(held.mode, "hold_in_place");
    assert.equal(held.bladesEngaged, false);
    const heldPose = sim.getPose();
    clock += 200;
    sim.step(0.2);
    assert.deepEqual(sim.getPose(), heldPose, "mower stays stationary while held in place");
  });

  it("enters hold_in_place immediately on hold/estop event", () => {
    let clock = 20_000;
    const sim = new MowerSim({ scenario: "curb_wedge", now: () => clock });
    assert.equal(sim.applyCommand({ seq: 1, t: clock, linear: -0.5, angular: 0 }), true);
    assert.equal(sim.getMode(), "manual");

    clock += 50;
    assert.equal(sim.applyHoldEvent({ type: "estop", seq: 2, t: clock, reason: "operator_estop" }), true);
    const tel = sim.telemetry();
    assert.equal(tel.mode, "hold_in_place");
    assert.equal(tel.bladesEngaged, false);
  });

  it("transitions to stuck: false, mode: autonomous_mowing once maneuvered clear of the jam zone", () => {
    let clock = 30_000;
    const sim = new MowerSim({ scenario: "tree_root", now: () => clock });

    // Reverse cleanly out of the oak root jam zone
    for (let seq = 1; seq <= 25; seq++) {
      clock += 100;
      sim.applyCommand({ seq, t: clock, linear: -1.0, angular: 0 });
      sim.step(0.1);
      if (!sim.isStuck()) break;
    }

    const tel = sim.telemetry();
    assert.equal(tel.stuck, false);
    assert.equal(tel.mode, "autonomous_mowing");
    assert.equal(tel.bladesEngaged, true);
  });
});
