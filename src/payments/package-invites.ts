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
 * - On a person's call (`ctx.actor`): `take`, the package's invites that
 *   person came in by. A Sphinx invite's link carries a token to its page,
 *   which hands it to the step; the first person whose call hands it over
 *   takes the invite, for good, while the daemon still has it. A web
 *   invite's person is the one its link signs in.
 */
import type { JoinLang } from "../public-join.js";
import { InviteError, type Invites, type InvitesList, type InviteView, type TakenInvite } from "./invites.js";

export type { TakenInvite } from "./invites.js";

/** An invite as its package sees it. */
export type PackageInvite = Omit<InviteView, "type" | "types"> & {
  /** A link to show a person to scan: `shortLink`, else `link`, as a QR code (an SVG). On a new invite, and on a listed web invite. */
  qrSvg?: string;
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
  /** A new invite, opening an app in the public view. An admin's call alone. */
  create(o: PackageInviteInput): Promise<PackageInvite>;
  /** The package's invites, newest first, each with who came in by it (`takenBy`). An admin's call alone. */
  list(): Promise<Omit<InvitesList, "invites"> & { invites: PackageInvite[] }>;
  /** Cancel a Sphinx invite the daemon still holds ready, or revoke a web invite (its link, and its person's sign-in by it, stop). An admin's call alone. */
  cancel(code: string): Promise<{ code: string; status: string }>;
  /** The package's invites the caller came in by: with `token` (what a Sphinx invite's link carried), that one is theirs from now on when nobody took it. A person's call. */
  take(o?: { token?: string }): Promise<{ invites: TakenInvite[] }>;
}

export interface InvitesDoorDeps {
  /** The invites, once the server made them. */
  invites(): Invites | undefined;
  /** Where people reach this server: the base of an invite's links. */
  base(): string | undefined;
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
    const admin = (what: string): string | undefined => {
      if (call.agentTool === true || call.app?.admin !== true || !call.app.name.startsWith(`${pkg}/`)) {
        throw new InviteError("forbidden", `${what} is for an admin, on one of ${pkg}'s own pages`);
      }
      return call.actor;
    };
    return Object.freeze({
      async create(o: PackageInviteInput) {
        const by = admin("making an invite");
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
          ...(by ? { by } : {}),
        });
        return withQr(packageView(made));
      },
      async list() {
        admin("listing invites");
        const out = await service().list({ base: base(), package: pkg });
        // A web invite's QR, as staff's list draws it: what staff show a person to scan.
        const invites = await Promise.all(out.invites.map((v) => (v.peel === false ? withQr(packageView(v)) : packageView(v))));
        return { ...out, invites };
      },
      async cancel(code: string) {
        admin("cancelling an invite");
        return service().cancel(code, { package: pkg });
      },
      async take(o: { token?: string } = {}) {
        if (!call.actor) throw new InviteError("forbidden", "an invite is taken by a person: this call has none");
        if (o.token !== undefined && typeof o.token !== "string") throw new InviteError("bad_request", "token is what an invite's link carried");
        const invites = await service().take({ package: pkg, person: call.actor, ...(o.token ? { token: o.token } : {}) });
        return { invites };
      },
    });
  };
}
