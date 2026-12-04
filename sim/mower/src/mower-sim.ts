/**
 * Pure TypeScript simulation core for the stuck robotic lawn mower
 * (Contracts §3 in plan.md).
 *
 * Deterministic stuck-mower yard scenarios:
 *  - `tree_root`:  wedged against a raised north oak tree root
 *  - `curb_wedge`: wedged against a concrete garden curb
 *  - `slope_slip`: slipping on a wet embankment slope
 *
 * Enforces:
 *  - Normalized differential-drive commands (`linear`, `angular` in [-1, 1])
 *  - Monotonic `seq` rejection and optional `activeActor` enforcement
 *  - 500 ms dead-man's-switch (`mode: "hold_in_place"`, blades off, drive zeroed)
 *  - Automatic transition to `stuck: false, mode: "autonomous_mowing"` once
 *    maneuvered clear of the obstacle jam zone
 */

export type MowerScenarioId = "tree_root" | "curb_wedge" | "slope_slip";

export type MowerMode = "stuck" | "manual" | "hold_in_place" | "autonomous_mowing" | "fault";

export interface MowerPose {
  x: number;
  y: number;
  yaw: number;
}

export interface MowerCommand {
  seq: number;
  t: number;
  linear: number;
  angular: number;
  hold?: boolean;
}

export interface MowerHoldEvent {
  type: "hold" | "estop";
  seq: number;
  t: number;
  reason?: string;
}

export interface MowerTelemetry {
  seq: number;
  ackSeq: number;
  ackT: number;
  t: number;
  mode: MowerMode;
  stuck: boolean;
  wheelSlip: number;
  bladesEngaged: boolean;
  pose: MowerPose;
  batteryPct: number;
}

export interface ObstacleBox {
  id: string;
  kind: "tree_root" | "curb" | "slope" | "fence";
  x: number;
  y: number;
  halfW: number;
  halfD: number;
  height: number;
}

export interface MowerScenario {
  id: MowerScenarioId;
  label: string;
  jamReason: string;
  startPose: MowerPose;
  /** Center and radius of the jam zone; leaving this zone clears `stuck`. */
  jamZone: { x: number; y: number; radius: number };
  obstacles: ObstacleBox[];
}

export const DEADMAN_TIMEOUT_MS = 500;
export const TELEMETRY_HZ = 15;
export const MAX_LINEAR_MPS = 1.6;
export const MAX_ANGULAR_RADPS = 2.0;
export const YARD_HALF_SIZE = 10;

export const SCENARIOS: Record<MowerScenarioId, MowerScenario> = {
  tree_root: {
    id: "tree_root",
    label: "North oak tree root jam",
    jamReason: "left_wheel_stall",
    startPose: { x: 0.0, y: 2.2, yaw: 0.0 },
    jamZone: { x: 0.0, y: 2.8, radius: 1.45 },
    obstacles: [
      { id: "oak-trunk", kind: "tree_root", x: 0.0, y: 4.1, halfW: 0.65, halfD: 0.65, height: 3.2 },
      { id: "oak-root-left", kind: "tree_root", x: -0.7, y: 3.25, halfW: 0.55, halfD: 0.35, height: 0.28 },
      { id: "oak-root-right", kind: "tree_root", x: 0.75, y: 3.3, halfW: 0.5, halfD: 0.3, height: 0.24 },
    ],
  },
  curb_wedge: {
    id: "curb_wedge",
    label: "Concrete garden curb wedge",
    jamReason: "chassis_curb_wedge",
    startPose: { x: -3.2, y: 2.6, yaw: 0.35 },
    jamZone: { x: -3.4, y: 3.2, radius: 1.45 },
    obstacles: [
      { id: "garden-curb", kind: "curb", x: -3.5, y: 4.0, halfW: 2.4, halfD: 0.35, height: 0.32 },
      { id: "planter-stone", kind: "curb", x: -4.6, y: 3.1, halfW: 0.45, halfD: 0.45, height: 0.45 },
    ],
  },
  slope_slip: {
    id: "slope_slip",
    label: "Wet embankment slope slip",
    jamReason: "wet_slope_slip",
    startPose: { x: 3.1, y: 2.3, yaw: -0.25 },
    jamZone: { x: 3.3, y: 2.9, radius: 1.5 },
    obstacles: [
      { id: "wet-slope", kind: "slope", x: 3.5, y: 4.2, halfW: 2.0, halfD: 0.85, height: 0.5 },
      { id: "retaining-log", kind: "curb", x: 2.2, y: 3.4, halfW: 0.4, halfD: 0.7, height: 0.3 },
    ],
  },
};

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

export interface MowerSimOptions {
  scenario?: MowerScenarioId;
  activeActor?: string;
  initialBatteryPct?: number;
  now?: () => number;
}

export class MowerSim {
  readonly scenario: MowerScenario;
  private readonly now: () => number;
  private activeActor?: string;
  private pose: MowerPose;
  private mode: MowerMode = "stuck";
  private stuck = true;
  private wheelSlip = 0.72;
  private bladesEngaged = false;
  private batteryPct: number;
  private telemetrySeq = 0;
  private lastCmdSeq = -1;
  private lastAckT = 0;
  private lastCmdAt = 0;
  private cmdLinear = 0;
  private cmdAngular = 0;
  private estopLatched = false;

  constructor(opts: MowerSimOptions = {}) {
    this.scenario = SCENARIOS[opts.scenario ?? "tree_root"] ?? SCENARIOS.tree_root;
    this.now = opts.now ?? Date.now;
    this.activeActor = opts.activeActor;
    this.pose = { ...this.scenario.startPose };
    this.batteryPct = opts.initialBatteryPct ?? 82;
  }

  setActiveActor(actor: string | undefined): void {
    this.activeActor = actor;
  }

  /** Apply an operator `cmd` message. Returns true if accepted. */
  applyCommand(cmd: MowerCommand, fromActor?: string): boolean {
    if (this.activeActor !== undefined && fromActor !== this.activeActor) return false;
    if (typeof cmd.seq !== "number" || !Number.isFinite(cmd.seq) || cmd.seq <= this.lastCmdSeq) return false;
    if (typeof cmd.linear !== "number" || typeof cmd.angular !== "number") return false;

    const t = this.now();
    this.lastCmdSeq = cmd.seq;
    this.lastAckT = typeof cmd.t === "number" && Number.isFinite(cmd.t) ? cmd.t : t;
    this.lastCmdAt = t;

    if (cmd.hold) {
      this.cmdLinear = 0;
      this.cmdAngular = 0;
      this.bladesEngaged = false;
      this.mode = "hold_in_place";
      return true;
    }

    if (this.estopLatched) {
      // Clear estop latch only on a deliberate zero-velocity command or new non-hold command
      this.estopLatched = false;
    }

    this.cmdLinear = clamp(cmd.linear, -1, 1);
    this.cmdAngular = clamp(cmd.angular, -1, 1);
    this.bladesEngaged = false;
    if (this.mode !== "autonomous_mowing") {
      this.mode = "manual";
    }
    return true;
  }

  /** Apply an immediate `hold` or `estop` event. Returns true if accepted. */
  applyHoldEvent(ev: MowerHoldEvent, fromActor?: string): boolean {
    if (this.activeActor !== undefined && fromActor !== this.activeActor) return false;
    if (typeof ev.seq === "number" && Number.isFinite(ev.seq) && ev.seq <= this.lastCmdSeq) return false;
    const t = this.now();
    if (typeof ev.seq === "number" && Number.isFinite(ev.seq)) this.lastCmdSeq = ev.seq;
    this.lastAckT = typeof ev.t === "number" && Number.isFinite(ev.t) ? ev.t : t;
    this.lastCmdAt = t;
    this.cmdLinear = 0;
    this.cmdAngular = 0;
    this.bladesEngaged = false;
    this.estopLatched = ev.type === "estop";
    this.mode = "hold_in_place";
    return true;
  }

  /**
   * Advance simulation by `dtSec` seconds.
   * Enforces the 500 ms dead-man's-switch and checks obstacle clearance.
   */
  step(dtSec: number): void {
    const dt = clamp(dtSec, 0, 0.25);
    const t = this.now();

    // Dead-man's-switch: if we were in manual mode and >500ms elapsed since last valid cmd
    if (this.mode === "manual" && t - this.lastCmdAt >= DEADMAN_TIMEOUT_MS) {
      this.cmdLinear = 0;
      this.cmdAngular = 0;
      this.bladesEngaged = false;
      this.mode = "hold_in_place";
    }

    if (this.mode === "manual" && !this.estopLatched) {
      // Yaw update (positive angular turns counter-clockwise / left)
      this.pose.yaw = normalizeAngle(this.pose.yaw + this.cmdAngular * MAX_ANGULAR_RADPS * dt);

      // Compute desired displacement along mower's forward heading (+Y when yaw = 0)
      const distFromJam = Math.hypot(this.pose.x - this.scenario.jamZone.x, this.pose.y - this.scenario.jamZone.y);
      const inJam = distFromJam < this.scenario.jamZone.radius;
      // Slightly reduced traction while inside jam zone, full traction outside
      const traction = inJam ? (this.scenario.id === "slope_slip" ? 0.55 : 0.72) : 1.0;
      const speed = this.cmdLinear * MAX_LINEAR_MPS * traction;

      const nx = clamp(this.pose.x - Math.sin(this.pose.yaw) * speed * dt, -YARD_HALF_SIZE + 0.6, YARD_HALF_SIZE - 0.6);
      const ny = clamp(this.pose.y + Math.cos(this.pose.yaw) * speed * dt, -YARD_HALF_SIZE + 0.6, YARD_HALF_SIZE - 0.6);

      if (!this.collides(nx, ny)) {
        this.pose.x = nx;
        this.pose.y = ny;
        this.wheelSlip = inJam ? Math.abs(this.cmdLinear) * (1 - traction) : 0.03;
      } else {
        // Blocked by obstacle: high wheel slip
        this.wheelSlip = Math.min(0.95, 0.55 + Math.abs(this.cmdLinear) * 0.4);
      }

      // Battery drains gently under drive
      this.batteryPct = Math.max(5, this.batteryPct - (Math.abs(this.cmdLinear) + Math.abs(this.cmdAngular)) * 0.015 * dt);

      // Check if mower has cleared the jam zone
      const afterDist = Math.hypot(this.pose.x - this.scenario.jamZone.x, this.pose.y - this.scenario.jamZone.y);
      if (this.stuck && afterDist >= this.scenario.jamZone.radius) {
        this.stuck = false;
        this.wheelSlip = 0.02;
        this.bladesEngaged = true;
        this.cmdLinear = 0;
        this.cmdAngular = 0;
        this.mode = "autonomous_mowing";
      }
    } else if (this.mode === "hold_in_place") {
      this.cmdLinear = 0;
      this.cmdAngular = 0;
      this.bladesEngaged = false;
      this.wheelSlip = 0;
    } else if (this.mode === "autonomous_mowing") {
      // Gentle autonomous forward sweep on clear lawn
      this.bladesEngaged = true;
      this.wheelSlip = 0.02;
      const speed = 0.35;
      const nx = clamp(this.pose.x - Math.sin(this.pose.yaw) * speed * dt, -YARD_HALF_SIZE + 1.0, YARD_HALF_SIZE - 1.0);
      const ny = clamp(this.pose.y + Math.cos(this.pose.yaw) * speed * dt, -YARD_HALF_SIZE + 1.0, YARD_HALF_SIZE - 1.0);
      if (!this.collides(nx, ny)) {
        this.pose.x = nx;
        this.pose.y = ny;
      } else {
        this.pose.yaw = normalizeAngle(this.pose.yaw + 0.8 * dt);
      }
    }
  }

  private collides(x: number, y: number): boolean {
    const mowerRadius = 0.38;
    for (const obs of this.scenario.obstacles) {
      if (
        x + mowerRadius > obs.x - obs.halfW &&
        x - mowerRadius < obs.x + obs.halfW &&
        y + mowerRadius > obs.y - obs.halfD &&
        y - mowerRadius < obs.y + obs.halfD
      ) {
        return true;
      }
    }
    return false;
  }

  /** Snapshot current telemetry matching Contracts §3. */
  telemetry(): MowerTelemetry {
    this.telemetrySeq += 1;
    return {
      seq: this.telemetrySeq,
      ackSeq: Math.max(0, this.lastCmdSeq),
      ackT: this.lastAckT,
      t: this.now(),
      mode: this.mode,
      stuck: this.stuck,
      wheelSlip: Number(this.wheelSlip.toFixed(3)),
      bladesEngaged: this.bladesEngaged,
      pose: {
        x: Number(this.pose.x.toFixed(3)),
        y: Number(this.pose.y.toFixed(3)),
        yaw: Number(this.pose.yaw.toFixed(3)),
      },
      batteryPct: Number(this.batteryPct.toFixed(1)),
    };
  }

  getPose(): MowerPose {
    return { ...this.pose };
  }

  getMode(): MowerMode {
    return this.mode;
  }

  isStuck(): boolean {
    return this.stuck;
  }
}

function normalizeAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}
