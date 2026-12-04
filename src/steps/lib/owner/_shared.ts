/**
 * What every `owner/*` step shares (plans/task-owners.md, part 2): an OWNER's
 * door, for an app opened by one of an owner's members. Like a worker's step
 * (`../task/_shared.ts`), it decides from its own caller — the page's viewer,
 * `ctx.actor` — never from its input, and runs only as an app page's own
 * call (`step_run`): never a workflow's step or an agent's tool. Which owner
 * is the input's; whether the viewer acts for it is the task store's to
 * check, on every call (`OwnerTasksCapability`). The door rides the worker
 * steps' own bag (`OWNER_TASKS`), never the shared one.
 */
import { type StepContext } from "../../../core.js";
import { pageCall } from "../../../run-step.js";
import type { OwnerTasksCapability } from "../../../tasks/tasks.js";

/** The key the app door hands an owner step the owner's door under, on that
 *  call's bag alone (createStrut's `workerServicesOf`). */
export const OWNER_TASKS = "ownerTasks";

export interface OwnerCall {
  door: OwnerTasksCapability;
  /** The viewer: the member acting. */
  actor: string;
}

export function ownerCall(type: string, ctx: StepContext | undefined): OwnerCall {
  if (!ctx?.app || !pageCall(ctx) || ctx.agentTool) {
    throw new Error(`${type} is an owner's member's: it runs only as an app page's own call (step_run), for the page's viewer — never a workflow's step or an agent's tool (plans/task-owners.md)`);
  }
  if (!ctx.actor) throw new Error(`${type}: sign in first — an owner's member is the page's signed-in viewer`);
  const door = (ctx.services as Record<string, unknown> | undefined)?.[OWNER_TASKS] as OwnerTasksCapability | undefined;
  if (!door) throw new Error(`${type}: this server has no owners' door on this call (strut's own task store, on an app page)`);
  return { door, actor: ctx.actor };
}
