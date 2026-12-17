/**
 * The `device/*` steps (src/devices.ts): an app's PAIRED DEVICES — a robot
 * that shows a code on its own screen, which an admin types into the app.
 *
 * Only as an ADMIN's own page call of the app (a one-step run, for its
 * viewer), and never a preview build's (`isPreviewLabel`: a page no person
 * published yet, which an agent opens with `app/look`): never an agent's
 * workflow step, a member's page or a host's call. A pairing makes a
 * credential on this server, as installing a package is an admin's act.
 * Not `adminClick`, which also needs the admin signed in by name: an admin
 * of a strut on someone's own network may sign in with the key alone.
 */
import type { AppRef, StepContext } from "../../../core.js";
import type { DevicesCapability } from "../../../devices.js";
import { isPreviewLabel } from "../../../apps/files.js";
import { isAdmin } from "../../../proposals.js";
import { pageCall } from "../../../run-step.js";

export async function deviceDoor(type: string, ctx: StepContext | undefined): Promise<{ devices: DevicesCapability; app: AppRef }> {
  if (!ctx?.app || !pageCall(ctx)) {
    throw new Error(`${type} runs only as an app's own page call, for an admin who pairs a device with it — never an agent's tool or a workflow's step`);
  }
  if (isPreviewLabel(ctx.app.version)) throw new Error(`${type}: a preview pairs, lists or removes no device — the app's published page does`);
  if ((await isAdmin(ctx)) !== true) throw new Error(`${type}: only an admin pairs, lists or removes this app's devices`);
  const devices = (ctx.services as { devices?: DevicesCapability } | undefined)?.devices;
  if (!devices) throw new Error(`${type} needs the paired devices (ctx.services.devices). The standard strut server provides them.`);
  return { devices, app: ctx.app };
}
