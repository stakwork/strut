import { z } from "zod";
import type { CardField } from "../../../core.js";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { PACKAGE_DIGEST } from "../../../packages/format.js";

/**
 * An AGENT asks to MERGE a push waiting for review; an ADMIN says yes
 * (plans/private-registry.md §2.3). A member's push, on a box whose
 * "Members can push packages" is "Review first", waits on no channel;
 * merging it puts it on `main`, where every teammate's desktop takes it at
 * its next sync — behind the same check as a push: `main` must still hold
 * the release it was built on. The step runs ONLY as a proposal an admin
 * accepted (`approver: "admin"`), and the door behind it
 * (`ctx.services.packages.merge`, createStrut) checks the accepted record
 * on disk for this very digest.
 *
 * The CARD says whose push it is and which files it changed. Declining is
 * Stadeum's button (`POST /packages/releases/:digest/decline`): a push left
 * waiting changes nothing.
 */

const input = z.object({
  digest: z.string().regex(PACKAGE_DIGEST, "a push is named by its release's digest, sha256:<64 hex>").describe("The push to merge: its digest, as GET /packages/releases lists it."),
});

export default defineStep({
  type: "package/merge",
  effect: "write",
  description:
    "Merge a push waiting for review: a member's release of a package, sent from their own strut to this server, goes onto the team's latest (`main`), " +
    "where every teammate's machine takes it at its next sync. Refused when the latest moved since the push was made: its pusher pulls and pushes again. " +
    "The call becomes a proposal on a card that says whose push it is and what it changed; strut merges it when an ADMIN accepts and tells you the result on a later turn. " +
    "Never merges on its own: a direct call is refused. When the person is not an admin, the call is refused (admin_required:) — tell them an admin merges it.",
  input,
  output: z.any(),
  approver: "admin",
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    const push = await ctx.services?.packages?.pushed?.(cfg.digest).catch(() => undefined);
    if (!push) return { title: "Merge a push", summary: `No push of ${cfg.digest} here.` };
    const who = push.actor ?? "someone";
    const title = `Merge ${who}'s push of ${push.package} ${push.version}`;
    const changed = push.changed.length ? push.changed.join(", ") : "nothing";
    const fields: CardField[] = [
      { label: "Package", value: `${push.package} ${push.version}`, kind: "ref" },
      { label: "Pushed by", value: who },
      { label: "Changed", value: changed },
    ];
    const summary =
      push.state !== "waiting"
        ? `${push.package} ${push.version} is ${push.state}, not waiting for review: the merge will be refused.`
        : `Puts ${who}'s ${push.package} ${push.version} on the team's latest, where every teammate's machine takes it at its next sync. Changed since the release it was built on: ${changed}.`;
    return { title, summary, fields, actions: { accept: "Merge", reject: "Don't merge" } };
  },
  outcome(out: { package?: string; version?: string }) {
    return out?.version ? `Merged ${out.package} ${out.version}.` : "Merged.";
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!ctx.proposal) {
      throw new Error(
        "package/merge runs only as a proposal an admin accepted: a merge reaches every teammate's machine, and an admin decides that, never a tool call. " +
          "Ask for it as a tool call the person approves (the agent's approve: list names it); a workflow step, meta/run-step or a subflow cannot reach it.",
      );
    }
    const door = ctx.services?.packages?.merge;
    if (!door) throw new Error("package/merge needs strut's package door (ctx.services.packages.merge); the standard strut server provides it.");
    return door(cfg.digest, { proposal: ctx.proposal.id, ...(ctx.actor ? { actor: ctx.actor } : {}) });
  },
});
