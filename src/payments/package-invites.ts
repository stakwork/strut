/**
 * THE INVITE DOOR: a package invites people to its own pages, and learns who
 * came in by which invite.
 *
 * A package whose `strut.yaml` says `requires.invites: true` (shown at
 * install, src/packages/format.ts) has `ctx.services.invites` on its steps'
 * bag, and no other step has it: strut hands the door to the registry, and
 * the fence puts it on that package's steps alone (src/packages/fence.ts).
 *
 * An invite is strut's way in, as staff's are (src/payments/invites.ts): a
 * Sphinx invite through Peel, with starting sats from this server's wallet,
 * or a web link that is its person's key. It opens an app in the public
 * view: the package's own worker page, or any page that calls its steps.
 * Strut never hears what an invite is for: the package keeps that, by the
 * invite's code.
 *
 * - On an admin's call from one of the package's own apps (`ctx.app.admin`),
 *   never an agent's tool: `create`, `list` and `cancel`, of the package's
 *   own invites alone.
 * - On a CUSTOMER's call (a member whose account an admin opened,
 *   src/payments/accounts.ts) from one of the package's own apps, never an
 *   agent's tool: the same three, of the invites they made alone. A Peel
 *   invite's starting sats come out of their account (`chargedSats`;
 *   `insufficient_funds` when it has less free) and go back to it once the
 *   wallet has them again (src/payments/invites.ts).
 * - On a person's call (`ctx.actor`): `take`, the package's invites that
 *   person came in by. A Sphinx invite's link carries a token to its page,
 *   which hands it to the step; the first person whose call hands it over
 *   takes the invite, for good, while the daemon still has it. A web
 *   invite's person is the one its link signs in.
 *
 * Strut's own invites — staff's, made by no package — count as the box's
 * human-provider package's (`provides.human`, src/human-provider.ts): the
 * package that answers the work they were for once a box's work moves there.
 * Its admin lists and cancels them beside its own, and a person who opens
 * one for the first time comes in by it on its pages (src/payments/invites.ts).
 */
import type { JoinLang } from "../public-join.js";
import { InviteError, type Invites, type InvitesList, type InviteView, type TakenInvite } from "./invites.js";

export type { TakenInvite } from "./invites.js";

/** An invite as its package sees it. */
export type PackageInvite = Omit<InviteView, "type" | "types"> & {
  /** A link to show a person to scan: `shortLink`, else `link`, as a QR code (an SVG). On a new invite, and on a listed one that may still be scanned (`scannable`). */
  qrSvg?: string;
  /** A customer's new Peel invite: the starting sats taken from their account. */
  chargedSats?: number;
};

export interface PackageInviteInput {
  /** The app its link opens, in the public view: the package's own page, or any page that calls its steps. */
  app: string;
  /** `false`: a web invite, whose link signs its person in in any browser. Left out: a Sphinx invite through Peel. */
  peel?: boolean;
  /** A Sphinx invite's starting sats; the payout settings' `inviteSats` when left out. */
  sats?: number;
  /** A web invite's name for its person, as people here see them. */
  name?: string;
  /** A free note staff keep with it, at most 200 characters. */
  note?: string;
  /** A free label: invites sharing one are a batch. */
  label?: string;
  /** The language of the invite's preview and join page. */
  lang?: JoinLang;
}

/** `ctx.services.invites`, bound to one package and one call. */
export interface InvitesCapability {
  /** A new invite, opening an app in the public view. An admin's call, or a customer's (a Peel invite's sats from their account). */
  create(o: PackageInviteInput): Promise<PackageInvite>;
  /** The package's invites, newest first, each with who came in by it (`takenBy`). An admin's call; a customer's lists their own. */
  list(): Promise<Omit<InvitesList, "invites"> & { invites: PackageInvite[] }>;
  /** Cancel a Sphinx invite the daemon still holds ready, or revoke a web invite (its link, and its person's sign-in by it, stop). An admin's call; a customer's cancels their own. */
  cancel(code: string): Promise<{ code: string; status: string }>;
  /** The package's invites the caller came in by: with `token` (what a Sphinx invite's link carried), that one is theirs from now on when nobody took it. A person's call. */
  take(o?: { token?: string }): Promise<{ invites: TakenInvite[] }>;
}

export interface InvitesDoorDeps {
  /** The invites, once the server made them. */
  invites(): Invites | undefined;
  /** Where people reach this server: the base of an invite's links. */
  base(): string | undefined;
  /** Whether `actor` is a CUSTOMER: a member whose account an admin opened. Left out: nobody is. */
  customer?(actor: string): Promise<boolean>;
  /** The package that answers `human` on this box, whose strut's own invites count as. Left out: none. */
  humanProvider?(): string | undefined;
}

/** What the door reads of the call. */
export interface InvitesCall {
  actor?: string;
  app?: { name: string; admin?: boolean };
  agentTool?: boolean;
}

export type InvitesDoor = (pkg: string, call: InvitesCall) => InvitesCapability;

/** The QR of what a person is shown to scan, loaded only when one is drawn. */
async function withQr<T extends { link?: string; shortLink?: string }>(v: T): Promise<T & { qrSvg?: string }> {
  const link = v.shortLink ?? v.link;
  if (!link) return v;
  const { qrSvg } = await import("../move/link.js");
  return { ...v, qrSvg: qrSvg(link) };
}

/** A listed invite a person may still scan: a web invite, which staff show
 *  again to sign its person in on another device, or a Sphinx invite still
 *  `sending` or `ready`, so a page that lost the one it just made (a phone's
 *  browser dropped the tab) shows its QR again. A used, failed or cancelled
 *  one's link opens nothing to join. */
function scannable(v: InviteView): boolean {
  return v.peel === false || v.status === "sending" || v.status === "ready";
}

/** Without the type fields: a package's invite names no kind of work. */
function packageView({ type: _type, types: _types, ...v }: InviteView): Omit<InviteView, "type" | "types"> {
  return v;
}

export function invitesDoor(deps: InvitesDoorDeps): InvitesDoor {
  return (pkg, call) => {
    const service = (): Invites => {
      const s = deps.invites();
      if (!s) throw new InviteError("no_invites", "this server makes no invites yet");
      return s;
    };
    const base = (): string => {
      const b = deps.base();
      if (!b) throw new Error("no_public_url: this server does not know where people reach it yet: open it in a browser once, or set STRUT_PUBLIC_URL");
      return b;
    };
    /** Whose call it is, from one of the package's own pages and never an
     *  agent's tool: an admin's, or a customer's (`owner`: their own invites alone). */
    const caller = async (what: string): Promise<{ by?: string; owner?: string }> => {
      const own = call.agentTool !== true && !!call.app?.name.startsWith(`${pkg}/`);
      if (own && call.app?.admin === true) return call.actor ? { by: call.actor } : {};
      if (own && call.actor && (await deps.customer?.(call.actor).catch(() => false))) return { by: call.actor, owner: call.actor };
      throw new InviteError("forbidden", `${what} is for an admin, or a customer, on one of ${pkg}'s own pages`);
    };
    /** Strut's own invites count as this package's when it answers `human` here. */
    const strutOwn = (): { strutOwn?: true } => (deps.humanProvider?.() === pkg ? { strutOwn: true } : {});
    return Object.freeze({
      async create(o: PackageInviteInput) {
        const who = await caller("making an invite");
        if (!o || typeof o.app !== "string" || !o.app) throw new InviteError("bad_request", "app is the name of the app an invite opens, in the public view");
        if (o.peel !== undefined && typeof o.peel !== "boolean") throw new InviteError("bad_request", "peel is true or false");
        if (o.label !== undefined && (typeof o.label !== "string" || o.label.length > 80)) throw new InviteError("bad_request", "label is a text of at most 80 characters");
        if (o.peel !== false && o.name !== undefined) throw new InviteError("bad_request", "name is a web invite's (peel: false): Peel has the person's own");
        const label = typeof o.label === "string" ? o.label.trim() : "";
        const made = await service().create({
          base: base(),
          package: pkg,
          app: o.app,
          ...(o.peel === false ? { peel: false } : {}),
          ...(o.sats !== undefined ? { sats: o.sats } : {}),
          ...(o.name !== undefined ? { name: o.name } : {}),
          ...(o.note !== undefined ? { note: o.note } : {}),
          ...(label ? { label } : {}),
          ...(o.lang !== undefined ? { lang: o.lang } : {}),
          ...(who.by ? { by: who.by } : {}),
          ...(who.owner ? { owner: who.owner } : {}),
        });
        const view = await withQr(packageView(made));
        return who.owner && made.peel !== false ? { ...view, chargedSats: made.sats } : view;
      },
      async list() {
        const who = await caller("listing invites");
        const out = await service().list({ base: base(), package: pkg, ...strutOwn(), ...(who.owner ? { owner: who.owner } : {}) });
        const invites = await Promise.all(out.invites.map((v) => (scannable(v) ? withQr(packageView(v)) : packageView(v))));
        return { ...out, invites };
      },
      async cancel(code: string) {
        const who = await caller("cancelling an invite");
        return service().cancel(code, { package: pkg, ...strutOwn(), ...(who.owner ? { owner: who.owner } : {}) });
      },
      async take(o: { token?: string } = {}) {
        if (!call.actor) throw new InviteError("forbidden", "an invite is taken by a person: this call has none");
        if (o.token !== undefined && typeof o.token !== "string") throw new InviteError("bad_request", "token is what an invite's link carried");
        const invites = await service().take({ package: pkg, ...strutOwn(), person: call.actor, ...(o.token ? { token: o.token } : {}) });
        return { invites };
      },
    });
  };
}
