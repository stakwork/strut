/**
 * The STAFF's door: the `/tasks/payouts…` routes (src/payments/payout-routes.ts),
 * as an in-process request in the admin's own name, for the four
 * `staff/payout*` steps the box's Workers app (an installed package's admin
 * app, src/apps/workers-app.ts) calls. The check and the door are
 * `../_admin-door.ts`'s, shared with `earnings/*`: only an admin's page
 * shown to an admin of this server, never a workflow, an agent's tool, a
 * model-written page or a member's. A route's refusal is the step's error,
 * its `code` first.
 */
import type { StepContext } from "../../../core.js";
import { adminDoorOf, bodyOrThrow } from "../_admin-door.js";

/** One `/tasks/payouts…` route through the door: its answer, or its refusal thrown. */
export async function staffCall(ctx: StepContext | undefined, type: string, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const door = adminDoorOf(ctx, type, "staffAdmin", "staff");
  return bodyOrThrow(await door.call(method, path, body, ctx?.actor));
}

/** A query string of the values given, `?` first; "" for none. */
export function query(q: Record<string, string | number | boolean | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}
