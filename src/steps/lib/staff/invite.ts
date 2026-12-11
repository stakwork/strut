import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { JOIN_LANGS } from "../../../public-join.js";
import { staffCall } from "./_door.js";

/** `staff/invite` (plans/human-steps.md §5.8): a worker's one link. */
export default defineStep({
  type: "staff/invite",
  effect: "write",
  description:
    "Invite a worker (POST /tasks/invites): the wallet's Sphinx daemon makes a Sphinx invite — paying the mixer for it, sats the worker's starting balance plus its price — and strut answers { code, link, shortLink?, sats, status, type?, types?, qrSvg }. " +
    "link is https://<public view>/public/join#…, for one person: on a phone (Android or iPhone) it gets Peel when they have none and signs them up with the invite, then opens Tasks (strut/tasks) — on `type` when a single kind of work is given, and granting each invite-only kind of work in `types` (or `type`). Someone who has Peel already goes straight to Tasks. " +
    "shortLink (https://<public view>/public/i/<code>) redirects to link while the invite is open: send it, not link. qrSvg is shortLink (else link) as a QR code (an SVG), as staff/types' share. sats left out is the payout settings' inviteSats. status is sending until the mixer has it, then ready. Only the box's Workers app (an installed package's admin app), shown to an admin. " +
    "peel: false makes a NO-PEEL invite instead: no Sphinx invite, no sats, no daemon. Its shortLink opens `app` (Tasks when left out) in the browser, signing in one person (optionally named by `name`), with the kinds of work in `types` (one or more); the browser keeps it to sign in again. The link is the person's key: every browser that opens it signs in as that one person, with the same balance and tasks, and can withdraw their pay. It never expires: staff/cancel-invite revokes it and stops the link (a session it started lasts its 30 days). It answers { code, link, shortLink, sats: 0, status: \"unused\", createdAt, type?, types?, peel: false, name?, app, note?, qrSvg }.",
  input: z.object({
    sats: z.number().int().positive().optional().describe("The worker's starting sats; the payout settings' inviteSats when left out."),
    type: z.string().min(1).optional().describe("A single kind of work the invite is for: Tasks opens it, and gives it when it is invite-only. Left out: open work alone."),
    types: z.array(z.string().min(1)).optional().describe("One or more kinds of work the invite is for: Tasks gives each invite-only one (and opens it directly when there is one). Left out or empty: open work alone."),
    label: z.string().max(80).optional().describe("A free label (a batch name such as \"Class A\"); the Workers app lists invites sharing one together."),
    peel: z.boolean().optional().describe("false: a no-Peel invite, signed in by the link itself in any browser. Left out: a Sphinx invite through Peel."),
    name: z.string().min(1).max(80).optional().describe("A no-Peel invite's optional name for the person it signs in, as people here see them."),
    app: z.string().min(1).optional().describe("A no-Peel invite's: the app its link opens (in the public view). Left out: Tasks (strut/tasks)."),
    note: z.string().max(200).optional().describe("A no-Peel invite's: a free note from staff (at most 200 characters), listed with it."),
    lang: z.enum(JOIN_LANGS).optional().describe("Optional language for the invite preview card and join page (\"en\", \"es\", \"de\", \"zh-Hans\", \"zh-Hant\"). When set, shortLink carries ?lang=<lang>."),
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
