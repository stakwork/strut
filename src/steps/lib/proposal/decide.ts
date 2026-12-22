import { z } from "zod";
import type { AppsCapability } from "../../../apps/apps.js";
import { hasStepGrant } from "../../../apps/grants.js";
import { defineStep, isFirstParty, type StepContext } from "../../../core.js";
import { pageSees, proposalsOf, proposalUrl } from "../../../proposals.js";
import { pageCall } from "../../../run-step.js";

/**
 * A PERSON's decision on a proposal, from strut's own app or an app explicitly
 * granted `proposal/decide` (plans/jamie-app.md §3, src/apps/grants.ts): what
 * `POST /proposals/:id/decide` does for a person token, as the page's viewer —
 * accept applies the step in code with the recorded input (the person's edits
 * merged), reject records the reason. Only the viewer's own proposals — and,
 * for an ADMIN here, one made in no conversation (the dream's: `pageSees`) and
 * one only an admin accepts, whoever's ask made it (`decides`). What only an
 * admin accepts (`StepDef.approver`: installing a package) the viewer accepts
 * only when they are an admin here (`AppRef.admin`): a member is refused it
 * (`admin_required:`) and may reject.
 *
 * It runs only as a FIRST-PARTY or explicitly granted page's own call
 * (`step_run`, a one-step run, never a host's or a visitor's): never from an
 * ungranted model-written page, and never as an agent's tool — a run the page
 * launched carries the page's app too, and a model never decides what it
 * proposed.
 */
export default defineStep({
  type: "proposal/decide",
  effect: "write",
  description:
    "A person's decision on a proposal, from strut's own app or an app explicitly granted `proposal/decide` (app/grant): accept runs the proposed step with its input (and `input`, the person's edits, merged), reject records `reason`. " +
    "Only the viewer's own proposals (and, for an admin, one no conversation made and any one only an admin accepts); one only an admin accepts (`approver: admin`) is accepted only by an admin of this strut server. Returns the record after the decision (status applied, rejected or failed). An agent never decides a proposal.",
  input: z.object({
    id: z.string().min(1).describe("The proposal id."),
    action: z.enum(["accept", "reject"]),
    input: z.record(z.string(), z.any()).optional().describe("The person's edits, merged one level onto the proposal's input on accept."),
    edits: z.record(z.string(), z.string()).optional().describe("Inline card edits keyed by EditableField.key, mapped onto input by StepDef.applyEdits on accept."),
    reason: z.string().optional().describe("Why, on a reject."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    if (!ctx.app || !ctx.actor || !pageCall(ctx) || ctx.host) {
      throw new Error(
        "proposal/decide is a person's decision: it runs only as a first-party or explicitly granted app's call, for its viewer (plans/jamie-app.md §3). A person decides at POST /proposals/:id/decide; an agent never does.",
      );
    }
    const apps = (ctx.services as { apps?: Pick<AppsCapability, "grantsOf"> } | undefined)?.apps;
    if (!isFirstParty(ctx.app) && !(await hasStepGrant(apps, ctx.app.name, "proposal/decide"))) {
      throw new Error(
        `proposal/decide is a person's decision: ${ctx.app.name} is not granted it — an admin grants it with app/grant { name: "${ctx.app.name}", step: "proposal/decide" } (or POST /apps/${encodeURIComponent(ctx.app.name)}/grants).`,
      );
    }
    const cap = proposalsOf(ctx.services);
    if (!cap?.decide) throw new Error("proposal/decide needs strut's proposals (ctx.services.proposals); the standard strut server provides them.");
    const admin = ctx.app?.admin === true;
    // The viewer decides as their person token does: their own. One made in
    // no conversation (the dream's) an admin decides as their session does.
    const rec = await cap.get(cfg.id);
    const unthreaded = !!rec && pageSees(rec, { admin });
    const outcome = await cap.decide(cfg.id, {
      action: cfg.action,
      ...(cfg.input ? { input: cfg.input } : {}),
      ...(cfg.edits ? { edits: cfg.edits } : {}),
      ...(cfg.reason ? { reason: cfg.reason } : {}),
      by: ctx.actor,
      scope: unthreaded ? "full" : "peer:person",
      // What only an admin accepts (`StepDef.approver`, package/install) is
      // the viewer's to accept only when the page's calls came with an
      // admin's scope (`AppRef.admin`, set by the app door): a member's
      // session or a person token is refused it, and may still reject.
      admin,
    });
    if (outcome.status !== 200) throw new Error((outcome.body as { error: string }).error);
    const p = outcome.body as { id: string };
    return { ...p, url: proposalUrl(p.id) };
  },
});
