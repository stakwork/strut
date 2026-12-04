/**
 * The ADMIN DOOR the `selling/*` steps go through (src/steps/lib/_admin-door.ts):
 * `GET`/`PUT /public-view`, `GET /public-view/runnable`, `GET
 * /public-view/needs`, `GET /workflows` and `GET /apps`,
 * as an in-process request in the viewer's own name, so a save the app makes
 * is the route's save, checked the same way. Only strut's own Selling app
 * (`strut/selling`) shown to an admin is handed it.
 */
import type { StepContext } from "../../../core.js";
import { adminDoorOf, type AdminDoor } from "../_admin-door.js";

export { bodyOrThrow } from "../_admin-door.js";

/** The door, or why this call may not use it. */
export function adminDoor(ctx: StepContext | undefined, type: string): AdminDoor {
  return adminDoorOf(ctx, type, "sellingAdmin", "Selling");
}
