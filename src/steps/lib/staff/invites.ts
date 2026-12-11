import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { staffCall } from "./_door.js";

/** `staff/invites` (plans/human-steps.md §5.8): the invites the daemon keeps, and strut's own no-Peel invites. */
export default defineStep({
  type: "staff/invites",
  effect: "read",
  description:
    "Worker invites (GET /tasks/invites): { invites, sats, why? } — each invite { code, link?, sats, status, createdAt?, type?, types? } newest first, status sending, ready, failed, used or cancelled, link the one it was sent with (opening Tasks; none while Tasks is not in the public view), type/types the kind(s) of work it is for (none: open work); sats what an invite gives when it names none; why that this server cannot invite (no_pay_credential, no_invites). A NO-PEEL invite (peel: false) is listed whatever the wallet can do: { code, link, shortLink, qrSvg, sats: 0, status, createdAt, type?, types?, by?, label?, peel: false, name?, app, note?, firstUsedAt?, revokedAt?, takenBy? } — status unused until a browser first signs in by it (firstUsedAt), then active, takenBy the worker it signs in (once a browser has), or revoked (revokedAt, staff/cancel-invite); it never expires; qrSvg is shortLink as a QR code (an SVG). Only the box's Workers app (an installed package's admin app), shown to an admin.",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx: StepContext) {
    const out = await staffCall(ctx, "staff/invites", "GET", "/tasks/invites");
    const invites = out["invites"];
    if (!Array.isArray(invites) || !invites.some((i) => i?.peel === false)) return out;
    // A no-Peel invite's QR, as staff/invite's: what staff show a person to scan.
    const { qrSvg } = await import("../../../move/link.js");
    return { ...out, invites: invites.map((i) => (i?.peel === false && typeof i.shortLink === "string" ? { ...i, qrSvg: qrSvg(i.shortLink) } : i)) };
  },
});
