/**
 * An ADMIN's CLICK on an app's page: what lets a person's act run from a
 * page's button besides an accepted proposal (stakwork/strut-code PLAN.md,
 * items 6 and 7: an admin promotes from the Code app). Read by
 * `github/dispatch-workflow` and `git/move-branch`.
 */
import type { StepContext } from "../../core.js";
import { pageCall } from "../../run-step.js";
import { isPreviewLabel } from "../../apps/files.js";

/**
 * The page's own call (`pageCall`), by a signed-in viewer who is an admin
 * of this server (`AppRef.admin`, set by the app door alone, never for a
 * member, a visitor or a host), and not a preview's. Strut cannot tell a
 * click from the page's own script, as with `github/merge-pr`'s Merge: what
 * it trusts is the app, whose grants name the step, in front of an admin.
 * A call the page's step makes with its context (a package's `promote`) is
 * still the page's call.
 */
export function adminClick(ctx: Pick<StepContext, "app" | "actor" | "nested" | "path" | "workflow"> | undefined): boolean {
  const app = ctx?.app;
  return !!app && app.admin === true && !!ctx.actor && !isPreviewLabel(app.version) && pageCall(ctx);
}
