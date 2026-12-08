import { z } from "zod";
import type { CardField } from "../../../core.js";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { PACKAGE_NAME } from "../../../packages/format.js";
import { PUSH_REPLACES } from "./_shared.js";

/**
 * An AGENT asks to PUSH a package to the box the person is linked to; the
 * PERSON says yes (plans/private-registry.md §2.6). A push builds the
 * package as this strut has it — the person's edits included — and sends it
 * to the peer's `POST /packages/releases` with the person's own token for
 * it: an outward act like `package/commit`, so the step runs ONLY as a
 * proposal an admin of THIS strut accepted (on a person's own desktop, the
 * person), and the door behind it (`ctx.services.packages.push`,
 * createStrut) checks the accepted record on disk for this very package,
 * peer and version.
 *
 * The CARD says where it goes, the release it builds on, what is changed
 * here, and what the box does with it: onto the team's latest at once, or
 * held for an admin there to review. A locked edit the team has since
 * changed is named in its own field (`PUSH_REPLACES`): the push replaces
 * that change, and the door sends over theirs only what the accepted card
 * named. An edit a teammate's change set aside is named too: it is not sent.
 */

const input = z.object({
  peer: z.string().min(1).describe("The box it goes to: a peer id on file here (strut/list-peers), the server the package is followed from."),
  package: z.string().regex(PACKAGE_NAME, "a package is named publisher/name").describe("The package, `publisher/name`, under the box's publisher name."),
  version: z
    .string()
    .min(1)
    .optional()
    .describe("The release's version label. Leave it out to count on from the release it builds on (1.4.0 → 1.4.1; a package's first push is 1.0.0)."),
});

export default defineStep({
  type: "package/push",
  effect: "write",
  description:
    "Push a package to the box this strut server is linked to (a peer): build it as it is here, the person's edits included, and send it to that server, where it goes onto the team's latest or waits for an admin there to review it. " +
    "Every workflow, step and app under the package's name goes, the ones made here too, with the Concept pages the release it builds on carries. " +
    "It takes the team's latest first. When a teammate changed an item that was edited here, the team's version becomes active here, the edit is set aside in the item's version history, and the push stops and names it (release_conflict:): say so, and never send the old edit over theirs unless the person asks. " +
    "The call becomes a proposal on a card that says where it goes and what changed; strut pushes it when the person accepts and tells you the result on a later turn. Never pushes on its own: a direct call is refused.",
  input,
  output: z.any(),
  approver: "admin",
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    const title = `Push ${cfg.package} to ${cfg.peer}`;
    const plan = await ctx.services?.packages?.pushPlan?.(cfg.package, cfg.peer, ctx.actor).catch(() => undefined);
    if (!plan) return { title, summary: `Builds ${cfg.package} as it is here and sends it to ${cfg.peer}.` };
    const onto = !plan.reachable
      ? `${cfg.peer} did not answer just now, so what it does with the push is not known`
      : plan.membersPush === "on"
        ? `it goes straight onto the team's latest on ${cfg.peer}, where every teammate's machine takes it at its next sync`
        : plan.membersPush === "review"
          ? `it waits on ${cfg.peer} for an admin there to review and merge it`
          : `${cfg.peer} takes no pushes from its members now, so it will be refused until an admin there turns that on`;
    const from = plan.base ? `${plan.base.version ?? plan.base.digest.slice(7, 19)}` : "nothing: a first push";
    const named = (change: string) => plan.changes.filter((c) => c.change === change).map((c) => c.name);
    const sent = [...named("edited"), ...named("new")];
    const changed = sent.length ? sent.join(", ") : "nothing yet";
    const replaces = plan.changes.filter((c) => c.replaces).map((c) => c.name);
    const aside = named("set-aside");
    const fields: CardField[] = [
      { label: "Package", value: `${cfg.package}${cfg.version ? ` ${cfg.version}` : ""}`, kind: "ref" },
      { label: "Goes to", value: cfg.peer },
      { label: "Builds on", value: from },
      { label: "Changed here", value: changed },
      ...(replaces.length ? [{ label: PUSH_REPLACES, value: replaces.join(", "), danger: true }] : []),
      ...(aside.length ? [{ label: "Set aside, not sent", value: aside.join(", ") }] : []),
    ];
    const summary =
      `Builds ${cfg.package} as it is here and sends it to ${cfg.peer}: ${onto}. Changed here since ${plan.base ? `${from}` : "it was made"}: ${changed}.` +
      (replaces.length ? ` Locked here, and the team changed ${replaces.length === 1 ? "it" : "them"} since: ${replaces.join(", ")}. This push replaces the team's change.` : "") +
      (aside.length ? ` Not sent: the team changed ${aside.join(", ")}, and the edit here was set aside in its history.` : "");
    return { title, summary, fields, actions: { accept: "Push", reject: "Don't push" } };
  },
  outcome(out: { package?: string; version?: string; state?: string; caughtUp?: boolean }) {
    if (!out?.version) return "Pushed.";
    const again = out.caughtUp ? " The team had a newer release: this server took it first, and the push went in on it." : "";
    return out.state === "waiting" ? `Pushed ${out.package} ${out.version}: it waits for an admin's review.${again}` : `Pushed ${out.package} ${out.version} onto the team's latest.${again}`;
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!ctx.proposal) {
      throw new Error(
        "package/push runs only as a proposal a person accepted: a push sends this server's edits to another server with the person's credential, and a person decides that, never a tool call. " +
          "Ask for it as a tool call the person approves (the agent's approve: list names it); a workflow step, meta/run-step or a subflow cannot reach it.",
      );
    }
    const door = ctx.services?.packages?.push;
    if (!door) throw new Error("package/push needs strut's package door (ctx.services.packages.push); the standard strut server provides it.");
    return door(cfg.package, { proposal: ctx.proposal.id, peer: cfg.peer, ...(cfg.version ? { version: cfg.version } : {}), ...(ctx.actor ? { actor: ctx.actor } : {}) });
  },
});
