/**
 * WORKER INVITES (plans/human-steps.md §5.8): staff invite a worker with
 * one https link. Strut asks the treasury daemon for a Sphinx invite (the
 * daemon pays the mixer for it, so it goes through the payer, which alone
 * holds the pay token) and hands staff
 *
 *     https://<public view>/public/join#action=i&d=…&c=…&a=<Tasks' URL>
 *
 * The invite rides after `#`, so it never reaches a server; `/public/join`
 * (src/public-join.ts) turns it back into `sphinx.chat://?action=i&…` for
 * Peel. `a=` is strut's own section, in the link alone: the share `link` of
 * TASKS (`strut/tasks`, `publicAppLinks`), percent-encoded, which Peel
 * opens once the worker is signed up (or at once, for someone who has Peel
 * already: Peel ignores the invite then). Every link opens Tasks, the
 * server's one work page, so a worker keeps one page per employer; the kind
 * of work an invite is FOR rides along (`type=`), and Tasks opens it — in
 * the app that draws it, with Back to Tasks. The mixer keeps only code →
 * starting sats, and the core's parser ignores a section it does not know.
 *
 * Tasks' URL carries the invite's own token (`input=invite=…`, auth.ts
 * `inviteToken`), handed to the page as its tool input: the page sends it
 * with `task/me` and `task/next`, and the task service gives that worker
 * the invite's kind of work when it is INVITE-ONLY (`enterInvite`), one
 * worker per invite, while the daemon still has it. An invite for open
 * work, or for none, gives no grant: open work lets anyone in on their
 * first `task/next` (ruling 9).
 *
 * The daemon keeps the invites (code, sats, status); strut keeps only what
 * each was for (`InviteNotes`, the kind of work), so a listing hands out
 * the link the worker was sent, and the task store keeps the grant an
 * invite made (`by: invite:<code>`).
 *
 * A NO-PEEL invite (`peel: false`) is strut's own: a `link_` code (as the
 * old grant links were), no Sphinx invite, no sats, no daemon. Its note keeps
 * the app it opens and the person's name (`signIn`). Its short link redirects
 * to the app's single-app link with `invite_code=<short>` (and `input=type=…`
 * for one kind of work), and no token: the page keeps `invite_code` in the
 * address bar, so a page the person bookmarks or copies is their key too.
 * The page signs in automatically with this browser's own P-256 key
 * (`POST /visitors/session { method: "key", inviteCode }`, web/src/api.ts)
 * and keeps the code in localStorage so it signs in again once its 30-day
 * session ends. Its person's invite-only work needs no token either: the
 * task service asks `ofPerson` for the invite that signs them in. THE LINK IS THE PERSON'S KEY (Evan, 2026-12-09): every
 * browser that opens it signs in as the same person, with the same balance
 * and tasks. The first browser's `p256:…` key becomes the person (`claimKey`,
 * `firstUsedAt`), who gets the invited name and task type grants. A browser
 * after it signs in as that person too, and its key is kept on the invite
 * (`signIn.keys`), so it signs the person's withdrawals as the first one does
 * (`holdsKey`, `POST /visitors/withdraw`): a new phone, another browser, or
 * one whose storage was cleared loses nothing. The invite has no expiry and
 * lasts until staff revoke it (`cancel`): revoking stops the link, further
 * sign-ins by it and the other browsers' withdrawals; a session already
 * started lasts its 30 days. Its status is `unused` until a browser first
 * signs in by it, then `active`, then `revoked` (`revokedAt`).
 *
 * A PACKAGE invites people too, through its invite door (`requires.invites`,
 * src/payments/package-invites.ts): the same two kinds of invite, opening the
 * app in the public view it names, noted as its (`package`). Strut never hears what such an
 * invite is for; it knows who came in by it. A web invite's person is the
 * one its link signs in; a Sphinx invite's is the first person whose call
 * hands the package the token its link carried (`take`, `takenBy`), for
 * good. Only that package lists, cancels and takes its invites.
 *
 * STRUT'S OWN invites (made by no package: staff's, before a package answered
 * `human`) count as the box's human-provider package's too (`strutOwn`, which
 * its door passes, src/payments/package-invites.ts): once a box's work moves
 * to that package, its admin lists and cancels them beside its own, and a
 * person who opens one for the first time comes in by it there, as by one of
 * its own. Strut's task store still gives its own work by them as before
 * (`ofPerson`, a token), and a Sphinx invite someone already came in by in
 * the task store (`takenBy`) is theirs, never another's.
 *
 * A CUSTOMER (a member whose account an admin opened, src/payments/accounts.ts)
 * invites people through a package's door too, on its own pages: the invite
 * is noted as theirs (`owner`), and only they list and cancel it there. A
 * Sphinx invite's starting sats come out of their account before the wallet
 * pays for it (an adjustment, refused when the account has less free), and
 * go back to it once the wallet has them again: the daemon cancelled it (a
 * cancel, or its person had Peel already, `spent`) or never paid for it
 * (`failed`). A cancel, a `spent` and a listing each give back what they
 * find, once (`returnedAt`; the ledger's key makes it once whatever).
 *
 * Never on a services bag: the staff's `/tasks/invites` routes hold it, and
 * the invite door holds it for a package, bound to that package.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { LightningError } from "./lightning.js";
import { INVITE_CODE, NO_INVITES, type InviteStatus, type Payer, type WalletInvite } from "./payer.js";
import { INVITE_SATS_MAX, type LedgerStore } from "./ledger.js";
import { publicAppLinks } from "../public-routes.js";
import { JOIN_LANGS, type JoinLang } from "../public-join.js";
import { inviteOf, inviteToken } from "../auth.js";
import { TASKS_APP } from "../apps/tasks-seed.js";

/** How long an invite's token lets its worker in. */
export const INVITE_TOKEN_DAYS = 90;

/** The URL an invite opens: Tasks' share link with the invite's token as
 *  the page's input (`?input=invite=…`, plans/apps.md §7.1) and the kind of
 *  work it is for (`type=…`, which Tasks opens). `types` is what the token
 *  gives (`inviteToken`); left out, as for an invite made before invites
 *  named their work, every invite-only type Tasks draws. Fixed by the
 *  invite's code, creation time and note, so a listing shows the link the
 *  worker was sent. */
export function invitedAppUrl(base: string, code: string, o: { createdAt?: string | undefined; type?: string | undefined; types?: string[] | undefined; app?: string | undefined } = {}): string {
  const app = o.app ?? TASKS_APP;
  const link = publicAppLinks(base, app).link;
  const made = o.createdAt ? Date.parse(o.createdAt) : NaN;
  const token = inviteToken(code, app, (Number.isFinite(made) ? made : Date.now()) + INVITE_TOKEN_DAYS * 86_400_000, o.types);
  const input = new URLSearchParams({ ...(token ? { invite: token } : {}), ...(o.type ? { type: o.type } : {}) }).toString();
  return input ? `${link}&input=${encodeURIComponent(input)}` : link;
}

/** The query param a no-Peel invite's redirect hands the page its short code in (web/src/api.ts keeps it). */
export const INVITE_CODE_PARAM = "invite_code";

/** A short link's code: 8 random bytes in base64url (11 characters), so unguessable. */
const SHORT_CODE = /^[A-Za-z0-9_-]{8,32}$/;

/** What strut keeps of an invite (the daemon keeps the rest): the kind(s) of
 *  work it is for, none for open work alone. */
export interface InviteNote {
  type?: string;
  /** The kinds of work it is for (one or more); takes precedence over legacy `type`. */
  types?: string[];
  /** The admin who made it (an actor); invites made before this have none. */
  by?: string;
  /** A free label staff gave it (a batch name, "Class A"): invites sharing one are listed together. */
  label?: string;
  /** The code of its short link (`<base>/public/i/<short>`), which redirects to the full join link while the invite is open. */
  short?: string;
  /** Optional language tag carried as `?lang=<lang>` on `shortLink` for localized link previews and join handoff. */
  lang?: JoinLang;
  /** A no-Peel invite's: the app its link opens, an optional `name` for the person, the person (`actor`: the `p256:…` key of the first browser to sign in by it), and the keys of the browsers that signed in by it after (`keys`, newest last, at most SIGN_IN_KEYS_MAX). */
  signIn?: { app: string; actor?: string; name?: string; keys?: string[] };
  /** When a no-Peel invite was made (the daemon keeps a Sphinx invite's). */
  createdAt?: string;
  /** A no-Peel invite's free note from staff (at most NOTE_MAX characters). */
  note?: string;
  /** When a browser first signed in by a no-Peel invite. */
  firstUsedAt?: string;
  /** When staff revoked a no-Peel invite: its link stops working. */
  revokedAt?: string;
  /** The package that made it, through its invite door: only that package lists, cancels and takes it. */
  package?: string;
  /** The app a package's Sphinx invite opens (Tasks when left out); a no-Peel invite's is `signIn.app`. */
  app?: string;
  /** A package's Sphinx invite: the person who came in by it (the first whose call handed the package its link's token) and when. A no-Peel invite's person is `signIn.actor`. */
  takenBy?: string;
  takenAt?: string;
  /** The customer whose invite it is (src/payments/accounts.ts): made on their call through a package's door, listed and cancelled by them alone. */
  owner?: string;
  /** A customer's Sphinx invite: the starting sats taken from their account (keyed `invite:<short>`), and when they went back to it. */
  chargedMsat?: number;
  returnedAt?: string;
}

/** A no-Peel invite's `note`: at most this many characters. */
export const NOTE_MAX = 200;

/** A no-Peel invite keeps at most this many other browsers' keys: the newest. */
export const SIGN_IN_KEYS_MAX = 20;

/** A no-Peel invite's status: `unused` until a browser first signs in by it, then `active`, `revoked` once staff revoke it. */
export type SignInInviteStatus = "unused" | "active" | "revoked";

/** The task types an invite note names: `undefined` when there is no note
 *  (legacy invite before notes: all invite-only types of the app), `[]` when
 *  open work alone, or the ordered list of type names. */
function noteTypes(note: InviteNote | undefined): string[] | undefined {
  if (!note) return undefined;
  if (Array.isArray(note.types) && note.types.length > 0) return note.types;
  if (note.type) return [note.type];
  return [];
}

/** The invites' notes, by code. */
export interface InviteNotes {
  all(): Promise<Record<string, InviteNote>>;
  set(code: string, note: InviteNote): Promise<void>;
}

export function memoryInviteNotes(): InviteNotes {
  const notes: Record<string, InviteNote> = {};
  return {
    all: async () => ({ ...notes }),
    set: async (code, note) => {
      notes[code] = { ...note };
    },
  };
}

/** The notes in one JSON file (`<dataDir>/tasks/invites.json`), written whole
 *  through a temporary file, one write after another. */
export function fileInviteNotes(path: string): InviteNotes {
  let queue: Promise<unknown> = Promise.resolve();
  const read = async (): Promise<Record<string, InviteNote>> => {
    const text = await readFile(path, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return "{}";
      throw err;
    });
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, InviteNote>) : {};
  };
  return {
    all: () => queue.then(read),
    set(code, note) {
      const next = queue.then(async () => {
        const notes = await read();
        notes[code] = { ...note };
        await mkdir(dirname(path), { recursive: true });
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(notes));
        await rename(tmp, path);
      });
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

export type InviteErrorCode =
  | "bad_request"
  | "no_worker_app"
  | "not_online"
  | "no_pay_credential"
  | "no_invites"
  | "unknown_invite"
  | "wallet_unavailable"
  | "wallet_refused"
  | "forbidden"
  | "insufficient_funds";

const STATUS: Record<InviteErrorCode, 400 | 403 | 404 | 409 | 501 | 502> = {
  bad_request: 400,
  forbidden: 403,
  no_worker_app: 409,
  not_online: 409,
  no_pay_credential: 409,
  no_invites: 501,
  unknown_invite: 404,
  wallet_unavailable: 502,
  wallet_refused: 409,
  insufficient_funds: 409,
};

/** A refusal: `code: sentence`, with the HTTP status its route answers. */
export class InviteError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 501 | 502;
  constructor(
    readonly code: InviteErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "InviteError";
    this.status = STATUS[code];
  }
}

/** An invite as staff see it: the daemon's, with `link` the join link and
 *  `type` the kind of work it is for. */
export interface InviteView {
  code: string;
  /** `https://<public view>/public/join#…`, when the daemon gave an invite
   *  and Tasks is in the public view. */
  link?: string;
  sats: number;
  /** The daemon's for a Sphinx invite; a no-Peel invite's `unused`, `active` or `revoked`. */
  status: InviteStatus | SignInInviteStatus;
  createdAt?: string;
  /** The single kind of work it opens when there is one; kept for backwards compatibility. */
  type?: string;
  /** The kinds of work it is for (and gives, when invite-only); absent when open work alone. */
  types?: string[];
  /** When its link stops working: createdAt + INVITE_TOKEN_DAYS. */
  expiresAt?: string;
  /** Who made it (an actor), when known. */
  by?: string;
  /** The label staff gave it (a batch name), when it has one. */
  label?: string;
  /** `<base>/public/i/<code>` (with `?lang=<lang>` when created with `lang`): what staff send instead of `link`, which is far too long to send. It redirects to `link`, so it works only while the invite does. */
  shortLink?: string;
  /** The language chosen when creating the invite, if any. */
  lang?: JoinLang;
  /** The worker who redeemed it, when `status` is `used` because Tasks
   *  granted work by it (an existing Peel account never makes the daemon
   *  say `used`). A no-Peel invite's: the person it signs in, once a browser
   *  has (so a worker's page can show their link again). */
  takenBy?: string;
  /** A no-Peel invite: `false`, with the person it signs in (`name`), the app it opens, staff's `note`, when a browser first signed in by it and when it was revoked. It never expires (no `expiresAt`). A package's Sphinx invite has its `app` and `note` too. */
  peel?: false;
  name?: string;
  app?: string;
  note?: string;
  firstUsedAt?: string;
  revokedAt?: string;
}

export interface InvitesList {
  invites: InviteView[];
  /** What an invite starts a worker with when staff name none. */
  sats: number;
  /** Why this server cannot invite: no pay credential, or a daemon without
   *  the routes. Absent when it can. */
  why?: "no_pay_credential" | "no_invites";
}

export interface InvitesDeps {
  /** The payer now, or null with no pay credential. */
  payer(): Promise<Payer | null>;
  /** The payout settings' `inviteSats`. */
  inviteSats(): Promise<number>;
  /** The apps in the public view. */
  publicApps(): Promise<string[]>;
  /** The app that draws task type `name`; undefined when there is no such type. */
  typeApp(name: string): Promise<string | undefined>;
  /** What each invite is for. Left out: kept in memory. */
  notes?: InviteNotes;
  /** Keep the name of the person a no-Peel invite signs in (people's names, as a host's). */
  setName?(actor: string, name: string): Promise<void>;
  /** The worker whose grants came by this invite (the task store's
   *  `grantedBy("invite:"+code)`, the first), if any. Left out: no one. */
  takenBy?(code: string): Promise<string | undefined>;
  /** The owner accounts a customer's Sphinx invite is paid from. Left out:
   *  an invite with an `owner` is refused. */
  ledger?(): Promise<Pick<LedgerStore, "accountCredit">>;
}

/** What resolving a short invite code (`/public/i/:code`) yields. */
export type ShortInviteResolution =
  | { status: "active"; link: string }
  | { status: "claimed"; peelLink: string }
  /** A no-Peel invite's: its app's single-app link with `invite_code` (no token: `ofPerson` gives its work). */
  | { status: "signIn"; link: string }
  | { status: "expired" };

export interface Invites {
  /** A new invite, its link opening Tasks on `type` (when a single type) and granting all invite-only types in `types`/`type`. */
  /** `peel: false`: a no-Peel invite, signing in `name` on `app` (Tasks when left out), with no Sphinx invite and no sats. */
  /** `package`: made by that package's invite door, opening `app` (a Sphinx invite too) with no kinds of work: the package keeps what it is for. */
  /** `owner`: a customer's, a Sphinx one's starting sats taken from their account first (`insufficient_funds` when it has less free). */
  create(o: { sats?: number; type?: string; types?: string[]; label?: string; lang?: JoinLang; base: string; by?: string; peel?: boolean; name?: string; app?: string; note?: string; package?: string; owner?: string }): Promise<InviteView>;
  /** Every invite the daemon keeps, newest first; with `package`, only the ones that package made (and strut's own, with `strutOwn`); with `owner`, only that customer's. */
  list(o: { base: string; package?: string; strutOwn?: boolean; owner?: string }): Promise<InvitesList>;
  /** Cancel a Sphinx invite at the daemon, or revoke a no-Peel invite (`revoked`). With `package`, only one that package made (or strut's own, with `strutOwn`); with `owner`, only that customer's. */
  cancel(code: string, o?: { package?: string; strutOwn?: boolean; owner?: string }): Promise<{ code: string; status: InviteStatus | SignInInviteStatus }>;
  /** Whether an invite may still let someone in: a Sphinx invite while the daemon has it (sending, ready, used), a `link_` code until revoked. */
  live(code: string): Promise<boolean>;
  /** A Sphinx invite has let its person in: when the daemon still holds it `ready` (an account Peel already had ignored it), cancel it so its starting sats come back. A failure is only logged. */
  spent(code: string): Promise<void>;
  /** `person` comes in by `package`'s invites (and strut's own, with `strutOwn`): with `token` (what a Sphinx invite's link carried), that invite becomes theirs when nobody took it and the daemon still has it, and its unused sats come back (`spent`). Answers every invite of the package that is the person's: a Sphinx invite they took, a live no-Peel invite that signs them in. A token that is not strut's, or another package's, or another's invite, gives nothing. */
  take(o: { package: string; strutOwn?: boolean; person: string; token?: string }): Promise<TakenInvite[]>;
  /** A `link_` code's: false once staff revoked it (a grant link made before notes: true). */
  linkLive(code: string): Promise<boolean>;
  /** A browser signs in by no-Peel invite `short` with its verified `p256:…` `key`: the `person` it signs in as. The first browser's key becomes the person (setting `firstUsedAt`); a later browser's is kept on the invite (`signIn.keys`). Names the person when the invite carries a name. Refused once revoked. */
  claimKey(short: string, key: string): Promise<{ ok: true; person: string } | { ok: false; reason: string }>;
  /** Whether `key` signed in by a live no-Peel invite whose person is `person`, so it signs that person's withdrawals. */
  holdsKey(person: string, key: string): Promise<boolean>;
  /** The live no-Peel invite that signs in `person`, as its token would name it (`code`, the `app` it opens, the `types` it gives): the task service's `enterInvite` with no token. */
  ofPerson(person: string): Promise<{ code: string; app: string; types?: string[] } | undefined>;
  /** Resolve a short code: `active` with its full join link while open and valid, `claimed` when already used (by a new signup or an existing account's grant), or `expired` for cancelled, failed, expired, or unknown links. Reads the daemon, so a cancelled or used invite stops at once. */
  resolveShort(short: string, base: string): Promise<ShortInviteResolution>;
}

/** An invite a person came in by, as its package reads it. */
export interface TakenInvite {
  code: string;
  /** The app its link opens. */
  app: string;
  /** When they came in by it: when they took a Sphinx invite, when a browser first signed in by a no-Peel one. */
  takenAt?: string;
}

/** A grant link's code begins so: strut's own, live without the daemon.
 *  Staff make none now (an invite works for someone who has Peel too); the
 *  links already sent keep working. */
export const GRANT_LINK_PREFIX = "link_";

/** The join link for a daemon's invite: its query after `#` (the
 *  `sphinx.chat://?` taken off), then `a=` the worker app's URL, encoded so
 *  its `&` and `=` stay inside the section. Undefined for an invite that is
 *  not `action=i&…`. */
export function joinLink(base: string, invite: string, appUrl?: string): string | undefined {
  const q = invite.trim().replace(/^sphinx\.chat:\/\/\?/i, "");
  if (!/^action=i&/.test(q) || !/(^|&)d=[^&]+/.test(q) || /[#\s]/.test(q)) return undefined;
  return `${base.replace(/\/+$/, "")}/public/join#${q}${appUrl ? `&a=${encodeURIComponent(appUrl)}` : ""}`;
}

/** A wallet's refusal as the route's. */
function fromWallet(err: unknown): never {
  if (err instanceof LightningError) {
    if (err.walletCode === NO_INVITES) throw new InviteError("no_invites", err.message);
    if (err.walletCode === "not_found") throw new InviteError("unknown_invite", err.message);
    if (err.code === "bad_request") throw new InviteError("bad_request", err.message);
    if (err.code === "wallet_refused") throw new InviteError("wallet_refused", err.message);
    throw new InviteError("wallet_unavailable", err.message);
  }
  throw err;
}

export function createInvites(deps: InvitesDeps): Invites {
  const notes = deps.notes ?? memoryInviteNotes();
  /** Is an invite (by its note) `package`'s: one it made, or strut's own (made by no package) when they count as its. */
  const ofPackage = (note: InviteNote | undefined, o: { package?: string; strutOwn?: boolean }): boolean =>
    !o.package || note?.package === o.package || (o.strutOwn === true && !note?.package);
  const view = (inv: WalletInvite, base: string, apps: string[], note: InviteNote | undefined): InviteView => {
    const types = noteTypes(note);
    const singleType = types && types.length === 1 ? types[0] : undefined;
    // Its app offline (Tasks, or a package's), no link: one that opened nothing after the sign-up would mislead.
    const link =
      inv.link && apps.includes(note?.app ?? TASKS_APP)
        ? joinLink(base, inv.link, invitedAppUrl(base, inv.code, { createdAt: inv.createdAt, type: singleType, types, ...(note?.app ? { app: note.app } : {}) }))
        : undefined;
    return {
      code: inv.code,
      ...(link ? { link } : {}),
      sats: inv.sats,
      status: inv.status,
      ...(inv.createdAt ? { createdAt: inv.createdAt } : {}),
      ...(singleType ? { type: singleType } : {}),
      ...(types && types.length > 0 ? { types } : {}),
      ...(Number.isFinite(Date.parse(inv.createdAt ?? "")) ? { expiresAt: new Date(Date.parse(inv.createdAt as string) + INVITE_TOKEN_DAYS * 86_400_000).toISOString() } : {}),
      ...(note?.by ? { by: note.by } : {}),
      ...(note?.label ? { label: note.label } : {}),
      ...(note?.lang ? { lang: note.lang } : {}),
      ...(note?.app ? { app: note.app } : {}),
      ...(note?.note ? { note: note.note } : {}),
      ...(link && note?.short
        ? { shortLink: `${base.replace(/\/+$/, "")}/public/i/${note.short}${note.lang ? `?lang=${encodeURIComponent(note.lang)}` : ""}` }
        : {}),
    };
  };
  /** A no-Peel invite as staff see it: its short link is the one to send. */
  const signInView = (code: string, note: InviteNote & { signIn: NonNullable<InviteNote["signIn"]> }, base: string): InviteView => {
    const types = noteTypes(note);
    const shortLink = `${base.replace(/\/+$/, "")}/public/i/${note.short}`;
    return {
      code,
      link: shortLink,
      shortLink,
      sats: 0,
      status: note.revokedAt ? "revoked" : note.firstUsedAt ? "active" : "unused",
      ...(note.createdAt ? { createdAt: note.createdAt } : {}),
      ...(types && types.length === 1 ? { type: types[0] } : {}),
      ...(types && types.length > 0 ? { types } : {}),
      ...(note.by ? { by: note.by } : {}),
      ...(note.label ? { label: note.label } : {}),
      peel: false,
      ...(note.signIn.name ? { name: note.signIn.name } : {}),
      app: note.signIn.app,
      ...(note.note ? { note: note.note } : {}),
      ...(note.firstUsedAt ? { firstUsedAt: note.firstUsedAt } : {}),
      ...(note.revokedAt ? { revokedAt: note.revokedAt } : {}),
      ...(note.signIn.actor ? { takenBy: note.signIn.actor } : {}),
    };
  };
  /** A token's take is one after another, so of two people with one link exactly one takes it. */
  let taking: Promise<unknown> = Promise.resolve();
  const payerOf = async (): Promise<Payer & Required<Pick<Payer, "invite" | "invites" | "cancelInvite">>> => {
    const payer = await deps.payer();
    if (!payer) throw new InviteError("no_pay_credential", "this server's wallet has no pay credential: an invite is paid for by the Sphinx daemon's pay token");
    if (!payer.invite || !payer.invites || !payer.cancelInvite) throw new InviteError("no_invites", "this server's wallet cannot make Sphinx invites: only a Sphinx daemon can");
    return payer as Payer & Required<Pick<Payer, "invite" | "invites" | "cancelInvite">>;
  };
  /** A customer's Sphinx invite's starting sats: taken from their account, and given back under the same key. */
  type Charge = { owner: string; msat: number; key: string };
  const accounts = async () => {
    if (!deps.ledger) throw new InviteError("no_invites", "this server keeps no accounts to pay a customer's invite from");
    return deps.ledger();
  };
  const charge = async (c: Charge, by: string | undefined) => {
    const r = await (await accounts()).accountCredit({ owner: c.owner, kind: "adjustment", msat: -c.msat, key: c.key, ...(by ? { actor: by } : {}), why: "a Peel invite's starting sats" });
    if (!r.ok) throw new InviteError("insufficient_funds", `${c.owner}'s account has ${r.account.freeMsat / 1000} sats free; this invite starts its person with ${c.msat / 1000}`);
  };
  const giveBack = async (c: Charge, why: string) => {
    await (await accounts()).accountCredit({ owner: c.owner, kind: "adjustment", msat: c.msat, key: `${c.key}:back`, why });
  };
  /** A customer's Sphinx invite whose sats the wallet has again — the daemon
   *  cancelled it, or never paid for it — gives them back to the account, once. */
  const returned = async (code: string, status: string): Promise<void> => {
    if (status !== "cancelled" && status !== "failed") return;
    const note = (await notes.all())[code];
    if (!note?.owner || !note.chargedMsat || !note.short || note.returnedAt) return;
    await giveBack({ owner: note.owner, msat: note.chargedMsat, key: `invite:${note.short}` }, `invite ${code} came back unused`);
    await notes.set(code, { ...((await notes.all())[code] ?? note), returnedAt: new Date().toISOString() });
  };
  const returnedLater = (code: string, status: string) =>
    returned(code, status).catch((err) => console.warn(`invite ${code}: giving its sats back to its customer failed; the next listing tries again:`, err instanceof Error ? err.message : err));

  return {
    async create(o) {
      const sats = o.sats ?? (await deps.inviteSats());
      if (!Number.isSafeInteger(sats) || sats < 1 || sats > INVITE_SATS_MAX) throw new InviteError("bad_request", `sats is a whole number from 1 to ${INVITE_SATS_MAX}`);
      if (o.lang !== undefined && !(JOIN_LANGS as readonly string[]).includes(o.lang)) {
        throw new InviteError("bad_request", `lang must be one of ${JOIN_LANGS.join(", ")}`);
      }
      const apps = await deps.publicApps();
      const noPeel = o.peel === false;
      // A package's Sphinx invite opens the app it names; strut's own opens Tasks.
      if (!noPeel && !o.package && (o.app !== undefined || o.note !== undefined)) throw new InviteError("bad_request", "app and note are a no-Peel invite's (peel: false): a Sphinx invite opens Tasks");
      const opens = noPeel || o.package ? (o.app ?? TASKS_APP) : TASKS_APP;
      if (!apps.includes(opens)) {
        throw new InviteError("no_worker_app", `${opens === TASKS_APP ? `the Tasks page (${TASKS_APP})` : opens} is not in the public view: put it online first, so the link has somewhere to open`);
      }
      if (o.type !== undefined && o.types !== undefined) {
        throw new InviteError("bad_request", "pass type or types, not both");
      }
      let requestedTypes: string[] = [];
      if (o.types !== undefined) {
        if (!Array.isArray(o.types) || !o.types.every((t) => typeof t === "string" && t.length > 0)) {
          throw new InviteError("bad_request", "types is a list of task type names");
        }
        requestedTypes = [...new Set(o.types)];
      } else if (o.type !== undefined) {
        if (typeof o.type !== "string" || !o.type) {
          throw new InviteError("bad_request", "type is a task type's name");
        }
        requestedTypes = [o.type];
      }
      for (const t of requestedTypes) {
        const app = await deps.typeApp(t);
        if (!app) throw new InviteError("bad_request", `no task type ${t}`);
        if (!apps.includes(app)) throw new InviteError("not_online", `${t} is answered in ${app}, which is not in the public view: put it online first`);
      }
      const text = typeof o.note === "string" ? o.note.trim() : "";
      if (o.note !== undefined && (typeof o.note !== "string" || text.length > NOTE_MAX)) throw new InviteError("bad_request", `note is a text of at most ${NOTE_MAX} characters`);
      if (noPeel) {
        const name = typeof o.name === "string" ? o.name.trim() : "";
        if (o.name !== undefined && (typeof o.name !== "string" || name.length > 80 || /[\r\n]/.test(name))) {
          throw new InviteError("bad_request", "name is one line of at most 80 characters");
        }
        const code = `${GRANT_LINK_PREFIX}${randomBytes(9).toString("hex")}`;
        const note = {
          ...(o.package ? { package: o.package } : {}),
          ...(o.owner ? { owner: o.owner } : {}),
          ...(requestedTypes.length === 1 ? { type: requestedTypes[0] } : {}),
          ...(requestedTypes.length > 0 ? { types: requestedTypes } : {}),
          ...(o.by ? { by: o.by } : {}),
          ...(o.label ? { label: o.label } : {}),
          short: randomBytes(8).toString("base64url"),
          signIn: { app: opens, ...(name ? { name } : {}) },
          ...(text ? { note: text } : {}),
          createdAt: new Date().toISOString(),
        };
        await notes.set(code, note);
        return signInView(code, note, o.base);
      }
      // Before anything is paid: the wallet that can.
      const payer = await payerOf();
      const short = randomBytes(8).toString("base64url");
      // A customer's: their account pays first, and gets it back if the wallet made none.
      const paid = o.owner ? { owner: o.owner, msat: sats * 1000, key: `invite:${short}` } : undefined;
      if (paid) await charge(paid, o.by);
      const inv = await payer.invite({ sats }).catch(async (err: unknown) => {
        if (paid) await giveBack(paid, "the wallet made no invite").catch((e) => console.error(`a customer's invite: giving back ${paid.msat / 1000} sats to ${paid.owner} failed:`, e));
        return fromWallet(err);
      });
      const note: InviteNote = {
        ...(requestedTypes.length === 1 ? { type: requestedTypes[0] } : {}),
        ...(requestedTypes.length > 0 ? { types: requestedTypes } : {}),
        ...(o.by ? { by: o.by } : {}),
        ...(o.label ? { label: o.label } : {}),
        ...(o.lang ? { lang: o.lang } : {}),
        ...(o.package ? { package: o.package, app: opens } : {}),
        ...(o.package && text ? { note: text } : {}),
        ...(paid ? { owner: paid.owner, chargedMsat: paid.msat } : {}),
        short,
      };
      await notes.set(inv.code, note);
      return view(inv, o.base, apps, note);
    },

    async list(o) {
      const [apps, sats, noted] = await Promise.all([deps.publicApps(), deps.inviteSats(), notes.all()]);
      // With a package: only the invites it made (and strut's own, when they count as its); with an owner, only that customer's.
      const mine = (code: string) => ofPackage(noted[code], o) && (!o.owner || noted[code]?.owner === o.owner);
      // No-Peel invites are strut's own: listed whatever the wallet can do.
      const own = Object.entries(noted).flatMap(([code, n]) => (n.signIn && mine(code) ? [signInView(code, { ...n, signIn: n.signIn }, o.base)] : []));
      const head = { sats };
      const newest = (list: InviteView[]) =>
        list.map((v, i) => ({ v, i })).sort((a, b) => (b.v.createdAt ?? "").localeCompare(a.v.createdAt ?? "") || a.i - b.i).map(({ v }) => v);
      let payer: Awaited<ReturnType<typeof payerOf>>;
      try {
        payer = await payerOf();
      } catch (err) {
        if (err instanceof InviteError && (err.code === "no_pay_credential" || err.code === "no_invites")) return { invites: newest(own), ...head, why: err.code };
        throw err;
      }
      let invites: WalletInvite[];
      try {
        invites = (await payer.invites()).filter((inv) => mine(inv.code));
      } catch (err) {
        if (err instanceof LightningError && err.walletCode === NO_INVITES) return { invites: newest(own), ...head, why: "no_invites" };
        return fromWallet(err);
      }
      // An invite that has made a grant is used, whatever the daemon says: an
      // existing account redeems it in Tasks and the daemon never hears (it
      // marks `used` only for a new sign-up). Only those the daemon still
      // holds as open (or cancelled by strut on that redeem) are read. A
      // package's invite says who took it on its note.
      const taken = new Map<string, string>();
      for (const inv of invites) {
        const who = noted[inv.code]?.takenBy;
        if (who) taken.set(inv.code, who);
      }
      if (deps.takenBy) {
        for (const inv of invites) {
          if (taken.has(inv.code)) continue;
          if (inv.status !== "ready" && inv.status !== "sending" && inv.status !== "cancelled") continue;
          const who = await deps.takenBy(inv.code).catch(() => undefined);
          if (who) taken.set(inv.code, who);
        }
      }
      // A customer's whose sats the wallet has again: back to their account.
      for (const inv of invites) if (noted[inv.code]?.chargedMsat && !noted[inv.code]?.returnedAt) await returnedLater(inv.code, inv.status);
      // Newest first; one with no time keeps the daemon's order, last.
      const sorted = invites.map((inv, i) => ({ inv, i })).sort((a, b) => (b.inv.createdAt ?? "").localeCompare(a.inv.createdAt ?? "") || a.i - b.i);
      const daemon = sorted.map(({ inv }) => {
        const v = view(inv, o.base, apps, noted[inv.code]);
        const who = taken.get(inv.code);
        return who ? { ...v, status: "used" as const, takenBy: who } : v;
      });
      return { invites: own.length ? newest([...own, ...daemon]) : daemon, ...head };
    },

    async resolveShort(short, base) {
      if (!SHORT_CODE.test(short)) return { status: "expired" };
      const noted = await notes.all();
      const code = Object.keys(noted).find((k) => noted[k]?.short === short);
      if (!code) return { status: "expired" };
      const signIn = noted[code]?.signIn;
      if (signIn) {
        // A no-Peel invite: redirect to the app with its short code, until revoked, while its app is online.
        // No token: the code is the person's key, and their sign-in gives the invite's work (`ofPerson`).
        const note = noted[code]!;
        if (note.revokedAt) return { status: "expired" };
        if (!(await deps.publicApps()).includes(signIn.app)) return { status: "expired" };
        const types = noteTypes(note);
        const input = types?.length === 1 ? `&input=${encodeURIComponent(new URLSearchParams({ type: types[0]! }).toString())}` : "";
        return { status: "signIn", link: `${publicAppLinks(base, signIn.app).link}${input}&${INVITE_CODE_PARAM}=${short}` };
      }
      const { invites } = await this.list({ base });
      const inv = invites.find((i) => i.code === code);
      if (!inv) return { status: "expired" };
      if (inv.status === "used") return { status: "claimed", peelLink: publicAppLinks(base, noted[code]?.app ?? TASKS_APP).peelLink };
      const open = inv.status === "ready" || inv.status === "sending";
      if (open && inv.link && (!inv.expiresAt || Date.parse(inv.expiresAt) > Date.now())) {
        return { status: "active", link: inv.link };
      }
      return { status: "expired" };
    },

    async cancel(code, o = {}) {
      if (typeof code !== "string" || !INVITE_CODE.test(code)) throw new InviteError("bad_request", "an invite's code is 1 to 128 letters, digits, - or _");
      const noted = (await notes.all())[code];
      if (!ofPackage(noted, o)) throw new InviteError("unknown_invite", `no invite ${code} of ${o.package}`);
      if (o.owner && noted?.owner !== o.owner) throw new InviteError("unknown_invite", `no invite ${code} of yours`);
      if (code.startsWith(GRANT_LINK_PREFIX)) {
        if (!noted?.signIn) throw new InviteError("unknown_invite", `no invite ${code}`);
        if (!noted.revokedAt) await notes.set(code, { ...noted, revokedAt: new Date().toISOString() });
        return { code, status: "revoked" };
      }
      const payer = await payerOf();
      const r = await payer.cancelInvite({ code }).catch(fromWallet);
      await returnedLater(code, r.status);
      return r;
    },

    async linkLive(code) {
      return !(await notes.all())[code]?.revokedAt;
    },

    async claimKey(short, key) {
      if (!SHORT_CODE.test(short)) return { ok: false, reason: "this invite link is not valid" };
      const noted = await notes.all();
      const code = Object.keys(noted).find((k) => noted[k]?.short === short);
      const note = code ? noted[code] : undefined;
      if (!code || !note?.signIn) return { ok: false, reason: "this invite link is not valid" };
      if (note.revokedAt) return { ok: false, reason: "this invite link has been revoked" };
      const person = note.signIn.actor ?? key;
      const keys = note.signIn.keys ?? [];
      const another = key !== person && !keys.includes(key);
      if (!note.signIn.actor || !note.firstUsedAt || another) {
        await notes.set(code, {
          ...note,
          signIn: { ...note.signIn, actor: person, ...(another ? { keys: [...keys, key].slice(-SIGN_IN_KEYS_MAX) } : {}) },
          firstUsedAt: note.firstUsedAt ?? new Date().toISOString(),
        });
      }
      if (note.signIn.name) await deps.setName?.(person, note.signIn.name).catch(() => undefined);
      return { ok: true, person };
    },

    async holdsKey(person, key) {
      return Object.values(await notes.all()).some((n) => n.signIn?.actor === person && !n.revokedAt && !!n.signIn.keys?.includes(key));
    },

    async ofPerson(person) {
      const noted = await notes.all();
      // Strut's own: a package's invite gives no work of strut's task store.
      const code = Object.keys(noted).find((k) => noted[k]?.signIn?.actor === person && !noted[k]?.revokedAt && !noted[k]?.package);
      const note = code ? noted[code] : undefined;
      if (!code || !note?.signIn) return undefined;
      const types = noteTypes(note);
      return { code, app: note.signIn.app, ...(types ? { types } : {}) };
    },

    async live(code) {
      // A grant link's code is strut's own: its signed token is the proof,
      // until staff cancel it (a no-Peel invite's).
      if (code.startsWith(GRANT_LINK_PREFIX)) return this.linkLive(code);
      const payer = await deps.payer();
      if (!payer?.invites) return false;
      const inv = (await payer.invites()).find((i) => i.code === code);
      return !!inv && (inv.status === "sending" || inv.status === "ready" || inv.status === "used");
    },

    // Invites are for NEW accounts. An account Peel already had ignores the
    // invite and opens its app, so its sats stay at the LSP and the daemon
    // never says "used": cancel any invite still "ready" once it let its
    // person in. A new account's sign-up redeems it as it registers, but the
    // daemon says "used" only once that account adds the server's, which
    // can come after the page's first call: that cancel finds nothing at the
    // LSP and ends `cancel_unconfirmed`, harmless. The daemon (stakwork/sphinx
    // wasm/daemon/src/wallet.ts, cancelInvite → cancelReady) cancels only a
    // `ready` invite (sending/failed/used: 409 not_cancellable). It asks the
    // LSP for the invite's sats back and marks it `cancelled` only once the
    // account balance rises by at most the invite's sats; if no rise comes
    // in time it stays `ready` with a reason starting `cancel_unconfirmed`
    // (it may have been used, or the sats may still arrive). Cancelling
    // takes nothing from the person it let in.
    async spent(code) {
      if (code.startsWith(GRANT_LINK_PREFIX)) return;
      const payer = await deps.payer();
      if (!payer?.invites || !payer.cancelInvite) return;
      const inv = (await payer.invites()).find((i) => i.code === code);
      if (inv?.status !== "ready") return;
      try {
        await returnedLater(code, (await payer.cancelInvite({ code })).status);
      } catch (err) {
        // A 409 not_cancellable (used meanwhile) or cancel_unconfirmed is fine: the person is in.
        console.warn(`invite ${code}: cancel not done:`, err instanceof Error ? err.message : err);
      }
    },

    async take(o) {
      const at = o.token ? inviteOf(o.token) : undefined;
      if (at) {
        const turn = taking.then(async () => {
          const note = (await notes.all())[at.code];
          // Only its package's Sphinx invite, nobody's yet, that the daemon still has.
          if (!note || !ofPackage(note, o) || note.signIn || note.takenBy) return false;
          // Strut's own: not one someone already came in by in the task store.
          if (!note.package) {
            const was = await deps.takenBy?.(at.code).catch(() => undefined);
            if (was && was !== o.person) return false;
          }
          if (!(await this.live(at.code).catch(() => false))) return false;
          await notes.set(at.code, { ...note, takenBy: o.person, takenAt: new Date().toISOString() });
          return true;
        });
        taking = turn.catch(() => undefined);
        // Not waited for: a cancel can take the daemon's 20 s, and this is the person's first look at the page.
        if (await turn) void this.spent(at.code).catch((err) => console.warn(`invite ${at.code}: spent failed:`, err));
      }
      const noted = await notes.all();
      return Object.entries(noted).flatMap(([code, n]): TakenInvite[] => {
        if (!ofPackage(n, o)) return [];
        if (n.signIn) return n.signIn.actor === o.person && !n.revokedAt ? [{ code, app: n.signIn.app, ...(n.firstUsedAt ? { takenAt: n.firstUsedAt } : {}) }] : [];
        return n.takenBy === o.person ? [{ code, app: n.app ?? TASKS_APP, ...(n.takenAt ? { takenAt: n.takenAt } : {}) }] : [];
      });
    },
  };
}
