import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { INVITE_CHANNELS, INVITE_EXPIRES_HOURS_MAX, INVITE_MAX_USES_LIMIT } from "../../../payments/invites.js";
import { JOIN_LANGS } from "../../../public-join.js";
import { staffCall } from "./_door.js";

/** `staff/invite` (plans/human-steps.md §5.8): a worker's one link. */
export default defineStep({
  type: "staff/invite",
  effect: "write",
  description:
    "Invite a worker (POST /tasks/invites): either a Sphinx invite (`channel: \"sphinx\"`, default — the wallet's Sphinx daemon pays the mixer for starting sats) or a Strut-native PWA invite (`channel: \"pwa\"` — 0 sats, no Sphinx daemon call, stored in SQLite with server-side single-use or capped multi-use enforcement and revocation). " +
    "Answers { code, channel, link, shortLink?, sats, status, type?, types?, expiresAt?, maxUses?, useCount?, qrSvg }. " +
    "shortLink (`https://<domain>/i/<code>` for PWA invites, `<base>/public/i/<code>` for Sphinx) redirects to the invite target while active: share it, not link. qrSvg encodes shortLink (else link) as an SVG QR code. Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({
    channel: z.enum(INVITE_CHANNELS).optional().describe("Invite channel: \"pwa\" for Strut-native 0-sat invites, \"sphinx\" (default) for Sphinx mixer invites."),
    sats: z.number().int().min(0).optional().describe("The worker's starting sats (Sphinx invites only; 0 or omitted for PWA invites; the payout settings' inviteSats when left out for Sphinx)."),
    type: z.string().min(1).optional().describe("A single kind of work the invite is for: Tasks opens it, and gives it when it is invite-only. Left out: open work alone."),
    types: z.array(z.string().min(1)).optional().describe("One or more kinds of work the invite is for: Tasks gives each invite-only one (and opens it directly when there is one). Left out or empty: open work alone."),
    label: z.string().max(80).optional().describe("A free label (a batch name such as \"Class A\"); the Workers app lists invites sharing one together."),
    lang: z.enum(JOIN_LANGS).optional().describe("Optional language for the invite preview card and join page (\"en\", \"es\", \"de\", \"zh-Hans\", \"zh-Hant\"). When set, shortLink carries ?lang=<lang>."),
    maxUses: z.number().int().min(1).max(INVITE_MAX_USES_LIMIT).optional().describe("Maximum distinct workers who may redeem this invite (default 1 = single-use; >1 only for channel \"pwa\")."),
    expiresInHours: z.number().positive().max(INVITE_EXPIRES_HOURS_MAX).optional().describe("Optional custom expiry in hours from now (default 90 days). Mutually exclusive with expiresAt."),
    expiresAt: z.string().min(1).optional().describe("Optional future ISO-8601 expiry timestamp. Mutually exclusive with expiresInHours."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const out = await staffCall(ctx, "staff/invite", "POST", "/tasks/invites", cfg);
    // The QR is of the short link when there is one: fewer modules, so it scans more easily.
    const link = typeof out["shortLink"] === "string" ? out["shortLink"] : out["link"];
    if (typeof link !== "string") return out;
    const { qrSvg } = await import("../../../move/link.js");
    return { ...out, qrSvg: qrSvg(link) };
  },
});
