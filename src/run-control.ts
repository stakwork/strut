/**
 * Run control — cancel, pause/resume for run TREES (RUN_CONTROL_SPEC.md §2).
 *
 * One mechanism: every in-flight run has a `RunController` registered at its
 * launch site. Nested launches (meta/run-workflow, the lab's optimizer
 * capability) attach their controller to the launching run's, so controls
 * apply to whole subtrees: cancelling an evolve run cancels its generations
 * and candidates; pausing a single candidate pauses only that candidate.
 *
 * All control is COOPERATIVE, at boundaries: the current unit of work (an LLM
 * call, a grader subprocess) completes — and is paid for, its output landing
 * in the journal — and the run consults `checkpoint()` before starting the
 * next unit. A cancel (never a pause) also stops what a step can stop: the
 * agent step aborts its model call in flight, and `exec`, `git` and the
 * agent's `bash` tool kill their subprocess; each watches `state`. The runner awaits `checkpoint()` between DAG steps, loop/foreach
 * iterations and retry attempts; leaf steps with long internal loops (the
 * agent step's tool loop, evolve-loop's generations) opt in via
 * `ctx.control`.
 */
import type { RunTrial } from "./core.js";

export type ControlState = "running" | "pausing" | "paused" | "cancelling";

/** Thrown out of `checkpoint()` when the run (or an ancestor) is cancelling.
 *  The runner treats it as a distinct outcome — `status: "cancelled"`, never
 *  the generic error path. Detected structurally (`isCancelledError`) rather
 *  than by `instanceof` because SDK stream plumbing may re-wrap errors. */
export class CancelledError extends Error {
  readonly isStrutCancelled = true;
  constructor(runId: string) {
    super(`Run ${runId} was cancelled`);
    this.name = "CancelledError";
  }
}

/** True when `err` is (or wraps, via `cause`) a CancelledError. */
export function isCancelledError(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; depth < 10 && e != null && typeof e === "object"; depth++) {
    const o = e as { isStrutCancelled?: unknown; name?: unknown; cause?: unknown };
    if (o.isStrutCancelled === true || o.name === "CancelledError") return true;
    e = o.cause;
  }
  return false;
}

/** The cooperative surface a step sees as `ctx.control` (a unit-scoped view
 *  of its run's `RunController` — see `RunController.forUnit`). */
export interface RunControl {
  readonly state: ControlState;
  /** Resolves immediately when running; blocks while (effectively) paused;
   *  throws `CancelledError` when (effectively) cancelling. */
  checkpoint(): Promise<void>;
}

export class RunController implements RunControl {
  readonly runId: string;
  readonly workflow: string;
  readonly parent?: RunController;
  readonly children = new Set<RunController>();
  /** The job the run was launched under, with the launch's name for it
   *  (`POST …/run { job, title }`) — what a listing shows of a run that has
   *  no summary yet. Set by `trackRun`; control never reads it. */
  job?: { id: string; title?: string };
  /** The Concept branch the run is on (src/branches.ts): set when it is
   *  tracked; what a branch's drop and the runs it starts read. */
  branch?: string;
  /** The run is a trial (`RunTrial`, src/core.ts): set when it is tracked;
   *  what the runs it starts inherit, and what the job launcher reads. */
  trial?: RunTrial;
  /** Its actor is no known person of this strut's (`StepContext.unknownActor`):
   *  set at its launch; what the jobs it starts inherit. */
  unknownActor?: true;

  /** OWN state — the effective state additionally inherits the strictest
   *  ancestor (any ancestor cancelling → cancelling; else any ancestor
   *  pausing → pausing). */
  private own: ControlState = "running";
  /** Parked `checkpoint()` calls, woken by `poke()` to re-read state. */
  private waiters: Array<() => void> = [];
  /** Units of work currently executing between boundaries (leaf step bodies).
   *  A unit-scoped checkpoint releases its unit while parked, so a subtree
   *  with every branch parked at a boundary reads `busy === 0`. */
  private busy = 0;

  constructor(runId: string, workflow: string, parent?: RunController) {
    this.runId = runId;
    this.workflow = workflow;
    if (parent) {
      this.parent = parent;
      parent.children.add(this);
    }
  }

  /** Effective state: strictest of self + ancestors; `pausing` reads as
   *  `paused` once the whole subtree is parked. */
  get state(): ControlState {
    const eff = this.effective();
    if (eff === "pausing" && this.quiesced()) return "paused";
    return eff;
  }

  private effective(): "running" | "pausing" | "cancelling" {
    let pausing = false;
    for (let c: RunController | undefined = this; c; c = c.parent) {
      if (c.own === "cancelling") return "cancelling";
      if (c.own === "pausing" || c.own === "paused") pausing = true;
    }
    return pausing ? "pausing" : "running";
  }

  /** The cooperative checkpoint (RUN_CONTROL_SPEC §2.2). */
  async checkpoint(): Promise<void> {
    for (;;) {
      const eff = this.effective();
      if (eff === "cancelling") throw new CancelledError(this.runId);
      if (eff === "running") return;
      // pausing/paused → park until a control call pokes us to re-check.
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
  }

  /** True when this run AND all descendants are parked at a boundary —
   *  nothing is mid-unit, so a restart loses no in-flight work. */
  quiesced(): boolean {
    if (this.busy > 0) return false;
    for (const child of this.children) if (!child.quiesced()) return false;
    return true;
  }

  /** Idempotent; applies to the whole subtree via the effective-state walk. */
  cancel(): void {
    this.own = "cancelling";
    this.poke();
  }

  /** FORCE cancel: `cancel()` plus abandoning every step body in flight in
   *  the subtree. Cancel is cooperative, so a step that never returns (a hung
   *  socket, a wedged subprocess) would hold the run `cancelling` forever;
   *  `raceForce` lets the runner stop waiting on it. The abandoned body is
   *  not killed — JS cannot — it is just no longer awaited. Idempotent. */
  force(): void {
    this.cancel();
    this.forceSubtree();
  }

  /** True when this run or an ancestor was force-cancelled. */
  get forced(): boolean {
    for (let c: RunController | undefined = this; c; c = c.parent) if (c.ownForced) return true;
    return false;
  }

  /** Await `work`, but reject with `CancelledError` the moment the run is
   *  force-cancelled (at once if it already was). */
  raceForce<T>(work: Promise<T>): Promise<T> {
    if (this.forced) {
      work.catch(() => {});
      return Promise.reject(new CancelledError(this.runId));
    }
    return new Promise<T>((resolve, reject) => {
      const onForce = () => {
        work.catch(() => {});
        reject(new CancelledError(this.runId));
      };
      this.forceListeners.add(onForce);
      work.then(resolve, reject).finally(() => this.forceListeners.delete(onForce));
    });
  }

  private ownForced = false;
  private forceListeners = new Set<() => void>();

  private forceSubtree(): void {
    this.ownForced = true;
    const fns = [...this.forceListeners];
    this.forceListeners.clear();
    for (const fn of fns) fn();
    for (const child of this.children) child.forceSubtree();
  }

  pause(): void {
    if (this.own === "running") this.own = "pausing";
    this.poke();
  }

  resume(): void {
    if (this.own !== "cancelling") this.own = "running";
    this.poke();
  }

  /** Mark a unit of work (a leaf step body) as executing. Callers MUST pair
   *  with `endUnit` in a finally. Kept adjacent to a passed `checkpoint()`
   *  (no interleaving await) so pause can never observe a false quiesce
   *  between the two. */
  beginUnit(): void {
    this.busy++;
  }

  endUnit(): void {
    this.busy--;
  }

  /** A unit-scoped view for `ctx.control`: its `checkpoint()` releases the
   *  enclosing unit while parked (so an agent step paused between tool calls
   *  counts as quiesced) and re-acquires it before continuing. The view
   *  remembers its controller (`controllerOf`) so `isAncestorRun` can read
   *  the tree through it without the view exposing cancel/pause. */
  forUnit(): RunControl {
    const controller = this;
    const view: RunControl = {
      get state() {
        return controller.state;
      },
      async checkpoint() {
        controller.endUnit();
        try {
          await controller.checkpoint();
        } finally {
          controller.beginUnit();
        }
      },
    };
    controllerOf.set(view, this);
    return view;
  }

  /** Unlink from the parent on unregister so a completed nested run stops
   *  counting toward the parent's quiescence. */
  detach(): void {
    this.parent?.children.delete(this);
  }

  /** Wake every parked checkpoint in the subtree to re-evaluate the
   *  effective state (resume releases them; cancel makes them throw; a
   *  waiter still effectively paused re-parks). */
  private poke(): void {
    const woken = this.waiters;
    this.waiters = [];
    for (const wake of woken) wake();
    for (const child of this.children) child.poke();
  }
}

/** The controller behind each `forUnit()` view. */
const controllerOf = new WeakMap<RunControl, RunController>();

/** True when `runId` is the run `control` belongs to, or an ANCESTOR of it —
 *  a run it was launched under (a nested launch attaches its controller to
 *  the launching run's, §2.2: `meta/run-workflow` from inside a job's turn).
 *  What lets a child run share its parent's job directory (`holdJob`,
 *  src/jobs.ts). False with no control, or a stand-in that is not a
 *  controller's view. */
/** The run `control` belongs to and every run above it, nearest first:
 *  what a check about the run TREE walks (src/remote.ts: a stranger's run,
 *  or one a peer launched, never spends credit this strut bought). */
export function runLineage(control: RunControl | undefined): RunController[] {
  const out: RunController[] = [];
  for (let c = control && controllerOf.get(control); c; c = c.parent) out.push(c);
  return out;
}

export function isAncestorRun(control: RunControl | undefined, runId: string): boolean {
  for (let c = control && controllerOf.get(control); c; c = c.parent) {
    if (c.runId === runId) return true;
  }
  return false;
}
