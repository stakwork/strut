/** What the `channel/*` steps share (plans/app-channels.md §5): a channel is
 *  an APP's, so by default they run with `ctx.app` set — in a step the app's
 *  page called, or a workflow the app launched — and they stamp what they send
 *  with the code that sent it, never a name the caller picks. A step or
 *  workflow belonging to a package may also name `app` on `channel/send`,
 *  `channel/derive` and `channel/device-token` to reach another app in the
 *  same package (`<pkg>/*`) or a worker app declaring `worker: <pkg>`. */
import { workflowOf, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { ChannelApp, Channels } from "../../../channels.js";
import { packagePrefixOf } from "../../../package-lookup.js";
import { fencedPackageOf } from "../../../packages/fence.js";
import { RUN_STEP_FLOW, runStepId } from "../../../run-step.js";
import type { AppsServices } from "../app/_shared.js";

/** The app whose channels this step reaches. */
export function channelApp(type: string, ctx: StepContext<unknown>): ChannelApp {
  if (!ctx.app) {
    throw new Error(
      `${type}: a channel is an app's — this step runs in a step the app's page called or a workflow the app launched (ctx.app), never on its own`,
    );
  }
  return ctx.app;
}

/** The app whose channels this step reaches, and the strut server's channels. */
export function channelDoor(type: string, ctx: StepContext<StrutCapabilities>): { app: ChannelApp; channels: Channels } {
  const app = channelApp(type, ctx);
  const channels = (ctx.services as Partial<StrutCapabilities> | undefined)?.channels;
  if (!channels) throw new Error(`${type} needs the strut server's channels (ctx.services.channels)`);
  return { app, channels };
}

/** The package of the executing step or workflow, if any.
 *  A package step wrapped by `fenceStep` carries its package on its fenced
 *  services bag (`fencedPackageOf`); otherwise a single-step run's step type
 *  (`senderCode`) or the current workflow frame (`ctx.frame?.workflow ?? workflowOf`). */
export function callerPackage(ctx: StepContext<unknown>): string | undefined {
  const fenced = fencedPackageOf(ctx.services);
  if (fenced) return fenced;
  const workflow = workflowOf(ctx);
  if (workflow === RUN_STEP_FLOW) return packagePrefixOf(senderCode(ctx));
  return packagePrefixOf(ctx.frame?.workflow ?? workflow);
}

/** Resolve the target app for a channel step that supports cross-app `app`.
 *  - When `target` is omitted, keeps the exact existing `ctx.app` behavior.
 *  - When `target` matches `ctx.app.name`, keeps `ctx.app` (preserving any preview label).
 *  - Otherwise, requires a caller belonging to a package and allows `target`
 *    only when it belongs to that same package (`<pkg>/*`) or is an app on
 *    this server whose manifest declares `worker: <pkg>`. */
export async function resolveChannelApp(
  type: string,
  ctx: StepContext<StrutCapabilities>,
  target?: string,
): Promise<ChannelApp> {
  if (target === undefined) return channelApp(type, ctx);
  if (ctx.app && target === ctx.app.name) return ctx.app;
  const pkg = callerPackage(ctx);
  if (!pkg) {
    throw new Error(`${type}: cross-app target "${target}" is only allowed from a step or workflow belonging to a package`);
  }
  // Every version of an app shares its channels (channels.ts `channelAppKey`): only a preview label matters.
  if (packagePrefixOf(target) === pkg) return { name: target, version: "" };
  const apps = (ctx.services as (Partial<StrutCapabilities> & AppsServices) | undefined)?.apps;
  const found = await apps?.manifestOf(target).catch(() => null);
  if (found?.manifest.worker === pkg) {
    return { name: target, version: found.version };
  }
  throw new Error(
    `${type}: "${target}" is outside package ${pkg} — a package may only target its own apps (${pkg}/*) or an app declaring worker: ${pkg}`,
  );
}

/** Like {@link channelDoor}, resolving an optional cross-app `target`. */
export async function resolveChannelDoor(
  type: string,
  ctx: StepContext<StrutCapabilities>,
  target?: string,
): Promise<{ app: ChannelApp; channels: Channels }> {
  const app = await resolveChannelApp(type, ctx, target);
  const channels = (ctx.services as Partial<StrutCapabilities> | undefined)?.channels;
  if (!channels) throw new Error(`${type} needs the strut server's channels (ctx.services.channels)`);
  return { app, channels };
}

/** Who sends, as strut stamps it: the workflow's name, or — in a step a
 *  page called through `step_run` — that step's type (a step run's path is
 *  `__run_step__/<type with / as .>`, read back through the registry). So a
 *  referee step's states are its own, whichever player set it off, and no
 *  page can replace them. */
export function senderCode(ctx: StepContext<unknown>): string {
  const workflow = workflowOf(ctx);
  if (workflow !== RUN_STEP_FLOW) return workflow;
  const id = (ctx.path ?? "").split("/")[1] ?? "";
  return Object.keys(ctx.registry ?? {}).find((t) => runStepId(t) === id) ?? id;
}
