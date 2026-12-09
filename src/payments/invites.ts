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
 * Never on a services bag: only the staff's `/tasks/invites` routes hold it.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { LightningError } from "./lightning.js";
import { INVITE_CODE, NO_INVITES, type InviteStatus, type Payer, type WalletInvite } from "./payer.js";
import { INVITE_SATS_MAX } from "./ledger.js";
import { publicAppLinks } from "../public-routes.js";
import { JOIN_LANGS, type JoinLang } from "../public-join.js";
import { inviteToken } from "../auth.js";
import { TASKS_APP } from "../apps/tasks-seed.js";
import {
  INVITE_CHANNELS,
  MemoryInviteStore,
  STORED_INVITE_STATUSES,
  type InviteChannel,
  type InviteStore,
  type StoredInvite,
  type StoredInviteStatus,
} from "../tasks/invite-store.js";

export { INVITE_CHANNELS, STORED_INVITE_STATUSES, type InviteChannel, type StoredInviteStatus };

/** How long an invite's token lets its worker in by default. */
export const INVITE_TOKEN_DAYS = 90;
/** Maximum uses allowed on a capped multi-use PWA invite. */
export const INVITE_MAX_USES_LIMIT = 10_000;
/** Maximum custom expiry window in hours (365 days). */
export const INVITE_EXPIRES_HOURS_MAX = 365 * 24;
/** Prefix for Strut-native PWA invite codes stored in `task_invites`. */
export const PWA_INVITE_PREFIX = "pwa_";

export type AnyInviteStatus = InviteStatus | StoredInviteStatus;

/** The URL an invite opens: Tasks' share link with the invite's token as
 *  the page's input (`?input=invite=…`, plans/apps.md §7.1) and the kind of
 *  work it is for (`type=…`, which Tasks opens). `types` is what the token
 *  gives (`inviteToken`); left out, as for an invite made before invites
 *  named their work, every invite-only type Tasks draws. Fixed by the
 *  invite's code, creation time and note, so a listing shows the link the
 *  worker was sent. */
export function invitedAppUrl(
  base: string,
  code: string,
  o: { createdAt?: string | undefined; expiresAt?: number | undefined; type?: string | undefined; types?: string[] | undefined } = {},
): string {
  const link = publicAppLinks(base, TASKS_APP).link;
  const made = o.createdAt ? Date.parse(o.createdAt) : NaN;
  const exp = o.expiresAt ?? (Number.isFinite(made) ? made : Date.now()) + INVITE_TOKEN_DAYS * 86_400_000;
  const token = inviteToken(code, TASKS_APP, exp, o.types);
  const input = new URLSearchParams({ ...(token ? { invite: token } : {}), ...(o.type ? { type: o.type } : {}) }).toString();
  return input ? `${link}&input=${encodeURIComponent(input)}` : link;
}

/** Direct URL for a Strut-native PWA invite:
 *  - On a custom domain (`https://<domain>`): `https://<domain>/?input=invite%3D<token>...` (or relative `/?input=...` when `relative: true`).
 *  - Without a custom domain: `<base>/?app=strut%2Ftasks&solo=1&public=1&input=invite%3D<token>...`. */
export function pwaInvitedAppUrl(
  origin: string,
  code: string,
  o: {
    customDomain: boolean;
    relative?: boolean;
    createdAt?: number;
    expiresAt?: number;
    type?: string;
    types?: string[];
    lang?: JoinLang;
  },
): string {
  const exp = o.expiresAt ?? (o.createdAt ?? Date.now()) + INVITE_TOKEN_DAYS * 86_400_000;
  const token = inviteToken(code, TASKS_APP, exp, o.types ?? []);
  const input = new URLSearchParams({ ...(token ? { invite: token } : {}), ...(o.type ? { type: o.type } : {}) }).toString();
  if (o.customDomain) {
    const qs = new URLSearchParams({ ...(input ? { input } : {}), ...(o.lang ? { lang: o.lang } : {}) }).toString();
    const prefix = o.relative ? "/" : `${origin.replace(/\/+$/, "")}/`;
    return qs ? `${prefix}?${qs}` : prefix;
  }
  const baseLink = publicAppLinks(origin, TASKS_APP).link;
  const extra = [
    ...(input ? [`input=${encodeURIComponent(input)}`] : []),
    ...(o.lang ? [`lang=${encodeURIComponent(o.lang)}`] : []),
  ];
  return extra.length ? `${baseLink}&${extra.join("&")}` : baseLink;
}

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
}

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
  | "already_used"
  | "wallet_unavailable"
  | "wallet_refused";

const STATUS: Record<InviteErrorCode, 400 | 404 | 409 | 501 | 502> = {
  bad_request: 400,
  no_worker_app: 409,
  not_online: 409,
  no_pay_credential: 409,
  no_invites: 501,
  unknown_invite: 404,
  already_used: 409,
  wallet_unavailable: 502,
  wallet_refused: 409,
};

/** A refusal: `code: sentence`, with the HTTP status its route answers. */
export class InviteError extends Error {
  readonly status: 400 | 404 | 409 | 501 | 502;
  constructor(
    readonly code: InviteErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "InviteError";
    this.status = STATUS[code];
  }
}

/** An invite as staff see it: either a Sphinx daemon invite or a Strut-native
 *  PWA invite stored in `task_invites`. */
export interface InviteView {
  code: string;
  /** `"pwa"` for Strut-native invites (0 sats, direct custom-domain link), `"sphinx"` for daemon invites. */
  channel: InviteChannel;
  /** Direct target URL: for PWA invites `https://<domain>/?input=invite=…` (or Tasks' public link); for Sphinx invites `https://<public view>/public/join#…`. */
  link?: string;
  sats: number;
  status: AnyInviteStatus;
  createdAt?: string;
  /** The single kind of work it opens when there is one; kept for backwards compatibility. */
  type?: string;
  /** The kinds of work it is for (and gives, when invite-only); absent when open work alone. */
  types?: string[];
  /** When its link stops working. */
  expiresAt?: string;
  /** Who made it (an actor), when known. */
  by?: string;
  /** The label staff gave it (a batch name), when it has one. */
  label?: string;
  /** Short link (`https://<domain>/i/<code>` for PWA, `<base>/public/i/<code>` for Sphinx, with `?lang=<lang>` when set): what staff share and encode in QR codes. */
  shortLink?: string;
  /** The language chosen when creating the invite, if any. */
  lang?: JoinLang;
  /** The worker who redeemed it, when known. */
  takenBy?: string;
  /** First worker who redeemed a Strut-native invite. */
  usedBy?: string;
  /** When a Strut-native invite was first redeemed (ISO string). */
  usedAt?: string;
  /** When a Strut-native invite was revoked by staff (ISO string). */
  revokedAt?: string;
  /** Staff actor who revoked a Strut-native invite. */
  revokedBy?: string;
  /** Maximum distinct workers who may redeem a Strut-native invite (default 1). */
  maxUses?: number;
  /** Number of distinct workers who have redeemed a Strut-native invite. */
  useCount?: number;
  /** All workers who redeemed a Strut-native invite, in order. */
  redeemers?: Array<{ actor: string; usedAt: string }>;
}

export interface InvitesList {
  invites: InviteView[];
  /** What an invite starts a worker with when staff name none. */
  sats: number;
  /** Why this server cannot make Sphinx invites: no pay credential, or a daemon without
   *  the routes. Absent when it can. PWA invites still work regardless. */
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
  /** What each Sphinx invite is for. Left out: kept in memory. */
  notes?: InviteNotes;
  /** The worker whose grants came by this invite (the task store's
   *  `grantedBy("invite:"+code)`, the first), if any. Left out: no one. */
  takenBy?(code: string): Promise<string | undefined>;
  /** The SQLite-backed Strut-native invite store (`tasks.inviteStore`).
   *  Left out: an in-memory store. */
  store?(create?: boolean): Promise<InviteStore | undefined>;
  /** Primary custom domain configured for `strut/tasks` in the public surface (e.g. `tasks.stakwork.com`). */
  tasksDomain?(): Promise<string | undefined>;
  /** Clock for expiry and timestamps (default `Date.now`). */
  now?(): number;
}

/** What resolving a short invite code (`/i/:code` or `/public/i/:code`) yields. */
export type ShortInviteResolution =
  | { status: "active"; link: string; channel?: "pwa" }
  | { status: "claimed"; peelLink: string }
  | { status: "claimed"; channel: "pwa"; tasksLink: string }
  | { status: "expired" };

export interface CreateInviteOptions {
  channel?: InviteChannel;
  sats?: number;
  type?: string;
  types?: string[];
  label?: string;
  lang?: JoinLang;
  maxUses?: number;
  expiresInHours?: number;
  expiresAt?: string;
  base: string;
  by?: string;
}

export interface Invites {
  /** A new invite: `channel: "pwa"` writes to `task_invites` (0 sats, no Sphinx daemon call);
   *  `channel: "sphinx"` (default) asks the Sphinx daemon for an invite. */
  create(o: CreateInviteOptions): Promise<InviteView>;
  /** Every invite (Strut-native PWA invites and Sphinx daemon invites), newest first. */
  list(o: { base: string; channel?: InviteChannel; status?: AnyInviteStatus }): Promise<InvitesList>;
  /** Cancel a Sphinx invite or revoke a Strut-native PWA invite. */
  cancel(code: string, by?: string): Promise<{ code: string; status: AnyInviteStatus; revokedAt?: string }>;
  /** Alias for `cancel`, revoking a Strut-native invite (or cancelling a Sphinx one). */
  revoke(code: string, by?: string): Promise<{ code: string; status: AnyInviteStatus; revokedAt?: string }>;
  /** Resolve a short code: `active` with its target link while open and valid, `claimed` when already used, or `expired` for cancelled, revoked, failed, expired, or unknown links. */
  resolveShort(short: string, base: string, o?: { host?: string; lang?: JoinLang }): Promise<ShortInviteResolution>;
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

/** Origin for a PWA invite: `https://<domain>` when a custom domain is configured
 *  (preserving `http:` only if `base` already uses that exact host over http),
 *  otherwise `base` itself. */
function pwaOrigin(base: string, domain: string | undefined): { origin: string; customDomain: boolean } {
  if (!domain) return { origin: base.replace(/\/+$/, ""), customDomain: false };
  try {
    const u = new URL(base);
    if (u.hostname.toLowerCase() === domain.toLowerCase()) {
      return { origin: `${u.protocol}//${u.host}`, customDomain: true };
    }
  } catch {
    // ignore malformed base
  }
  return { origin: `https://${domain}`, customDomain: true };
}

export function createInvites(deps: InvitesDeps): Invites {
  const notes = deps.notes ?? memoryInviteNotes();
  const fallbackStore = deps.store ? undefined : new MemoryInviteStore();
  const getStore = async (create: boolean): Promise<InviteStore | undefined> =>
    deps.store ? deps.store(create) : fallbackStore;
  const now = () => (deps.now ? deps.now() : Date.now());

  const sphinxView = (inv: WalletInvite, base: string, online: boolean, note: InviteNote | undefined): InviteView => {
    const types = noteTypes(note);
    const singleType = types && types.length === 1 ? types[0] : undefined;
    // Tasks offline, no link: one that opened nothing after the sign-up would mislead.
    const link =
      inv.link && online
        ? joinLink(base, inv.link, invitedAppUrl(base, inv.code, { createdAt: inv.createdAt, type: singleType, types }))
        : undefined;
    return {
      code: inv.code,
      channel: "sphinx",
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
      ...(link && note?.short
        ? { shortLink: `${base.replace(/\/+$/, "")}/public/i/${note.short}${note.lang ? `?lang=${encodeURIComponent(note.lang)}` : ""}` }
        : {}),
    };
  };

  const pwaView = (inv: StoredInvite, base: string, online: boolean, configuredDomain: string | undefined): InviteView => {
    const types = inv.types?.length ? inv.types : undefined;
    const singleType = types && types.length === 1 ? types[0] : undefined;
    const lang = inv.lang as JoinLang | undefined;
    const domain = configuredDomain ?? inv.domain;
    const { origin, customDomain } = pwaOrigin(base, domain);
    const link = online
      ? pwaInvitedAppUrl(origin, inv.code, {
          customDomain,
          createdAt: inv.createdAt,
          expiresAt: inv.expiresAt,
          type: singleType,
          types: types ?? [],
          lang,
        })
      : undefined;
    const shortLink = online
      ? `${origin}/i/${inv.short}${lang ? `?lang=${encodeURIComponent(lang)}` : ""}`
      : undefined;
    return {
      code: inv.code,
      channel: inv.channel,
      ...(link ? { link } : {}),
      ...(shortLink ? { shortLink } : {}),
      sats: 0,
      status: inv.status,
      createdAt: new Date(inv.createdAt).toISOString(),
      ...(inv.expiresAt !== undefined ? { expiresAt: new Date(inv.expiresAt).toISOString() } : {}),
      ...(singleType ? { type: singleType } : {}),
      ...(types ? { types } : {}),
      ...(inv.createdBy ? { by: inv.createdBy } : {}),
      ...(inv.label ? { label: inv.label } : {}),
      ...(lang ? { lang } : {}),
      maxUses: inv.maxUses,
      useCount: inv.useCount,
      ...(inv.usedBy ? { usedBy: inv.usedBy, takenBy: inv.usedBy } : {}),
      ...(inv.usedAt !== undefined ? { usedAt: new Date(inv.usedAt).toISOString() } : {}),
      ...(inv.revokedAt !== undefined ? { revokedAt: new Date(inv.revokedAt).toISOString() } : {}),
      ...(inv.revokedBy ? { revokedBy: inv.revokedBy } : {}),
      ...(inv.redeemers.length > 0
        ? { redeemers: inv.redeemers.map((r) => ({ actor: r.actor, usedAt: new Date(r.usedAt).toISOString() })) }
        : {}),
    };
  };

  const tasksOnline = async () => (await deps.publicApps()).includes(TASKS_APP);
  const payerOf = async (): Promise<Payer & Required<Pick<Payer, "invite" | "invites" | "cancelInvite">>> => {
    const payer = await deps.payer();
    if (!payer) throw new InviteError("no_pay_credential", "this server's wallet has no pay credential: an invite is paid for by the Sphinx daemon's pay token");
    if (!payer.invite || !payer.invites || !payer.cancelInvite) throw new InviteError("no_invites", "this server's wallet cannot make Sphinx invites: only a Sphinx daemon can");
    return payer as Payer & Required<Pick<Payer, "invite" | "invites" | "cancelInvite">>;
  };

  const cancelOrRevoke = async (code: string, by?: string): Promise<{ code: string; status: AnyInviteStatus; revokedAt?: string }> => {
    if (typeof code !== "string" || !INVITE_CODE.test(code)) throw new InviteError("bad_request", "an invite's code is 1 to 128 letters, digits, - or _");
    const store = await getStore(false);
    if (store) {
      const existing = await store.get(code, now());
      if (existing) {
        const res = await store.revoke(code, by, now());
        if (!res.ok) {
          if (res.reason === "already_used") throw new InviteError("already_used", "this invite has already been used");
          throw new InviteError("unknown_invite", `no invite ${code}`);
        }
        return {
          code: res.invite.code,
          status: "revoked",
          ...(res.invite.revokedAt !== undefined ? { revokedAt: new Date(res.invite.revokedAt).toISOString() } : {}),
        };
      }
    }
    const payer = await payerOf();
    return payer.cancelInvite({ code }).catch(fromWallet);
  };

  return {
    async create(o) {
      const channel: InviteChannel = o.channel ?? "sphinx";
      if (!(INVITE_CHANNELS as readonly string[]).includes(channel)) {
        throw new InviteError("bad_request", `channel must be one of ${INVITE_CHANNELS.join(", ")}`);
      }
      if (o.lang !== undefined && !(JOIN_LANGS as readonly string[]).includes(o.lang)) {
        throw new InviteError("bad_request", `lang must be one of ${JOIN_LANGS.join(", ")}`);
      }
      if (o.maxUses !== undefined) {
        if (!Number.isSafeInteger(o.maxUses) || o.maxUses < 1 || o.maxUses > INVITE_MAX_USES_LIMIT) {
          throw new InviteError("bad_request", `maxUses is a whole number from 1 to ${INVITE_MAX_USES_LIMIT}`);
        }
        if (channel === "sphinx" && o.maxUses !== 1) {
          throw new InviteError("bad_request", "Sphinx invites are single-use; use channel \"pwa\" for multi-use invites");
        }
      }
      if (o.expiresInHours !== undefined && o.expiresAt !== undefined) {
        throw new InviteError("bad_request", "pass expiresInHours or expiresAt, not both");
      }
      let expiresAtMs: number | undefined;
      const createdAtMs = now();
      if (o.expiresInHours !== undefined) {
        if (typeof o.expiresInHours !== "number" || !Number.isFinite(o.expiresInHours) || o.expiresInHours <= 0 || o.expiresInHours > INVITE_EXPIRES_HOURS_MAX) {
          throw new InviteError("bad_request", `expiresInHours must be between 0 and ${INVITE_EXPIRES_HOURS_MAX}`);
        }
        expiresAtMs = createdAtMs + Math.round(o.expiresInHours * 3_600_000);
      } else if (o.expiresAt !== undefined) {
        const parsed = Date.parse(o.expiresAt);
        if (!Number.isFinite(parsed) || parsed <= createdAtMs) {
          throw new InviteError("bad_request", "expiresAt must be a valid future ISO timestamp");
        }
        expiresAtMs = parsed;
      }

      if (channel === "pwa") {
        if (o.sats !== undefined && o.sats !== 0) {
          throw new InviteError("bad_request", "PWA invites carry 0 sats (no Sphinx mixer invite is created)");
        }
      } else {
        const sats = o.sats ?? (await deps.inviteSats());
        if (!Number.isSafeInteger(sats) || sats < 1 || sats > INVITE_SATS_MAX) {
          throw new InviteError("bad_request", `sats is a whole number from 1 to ${INVITE_SATS_MAX}`);
        }
      }

      const apps = await deps.publicApps();
      if (!apps.includes(TASKS_APP)) {
        throw new InviteError("no_worker_app", `the Tasks page (${TASKS_APP}) is not in the public view: put it online first, so the link has somewhere to open`);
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

      if (channel === "pwa") {
        const store = await getStore(true);
        if (!store) throw new InviteError("bad_request", "invite store is unavailable");
        const domain = await deps.tasksDomain?.();
        const code = `${PWA_INVITE_PREFIX}${randomBytes(16).toString("hex")}`;
        const short = randomBytes(8).toString("base64url");
        const exp = expiresAtMs ?? createdAtMs + INVITE_TOKEN_DAYS * 86_400_000;
        const stored = await store.create({
          code,
          short,
          channel: "pwa",
          maxUses: o.maxUses ?? 1,
          ...(requestedTypes.length > 0 ? { types: requestedTypes } : {}),
          ...(o.by ? { createdBy: o.by } : {}),
          createdAt: createdAtMs,
          expiresAt: exp,
          ...(o.label ? { label: o.label } : {}),
          ...(o.lang ? { lang: o.lang } : {}),
          ...(domain ? { domain } : {}),
        });
        return pwaView(stored, o.base, true, domain);
      }

      const sats = o.sats ?? (await deps.inviteSats());
      // Before anything is paid: the wallet that can.
      const payer = await payerOf();
      const inv = await payer.invite({ sats }).catch(fromWallet);
      const note: InviteNote = {
        ...(requestedTypes.length === 1 ? { type: requestedTypes[0] } : {}),
        ...(requestedTypes.length > 0 ? { types: requestedTypes } : {}),
        ...(o.by ? { by: o.by } : {}),
        ...(o.label ? { label: o.label } : {}),
        ...(o.lang ? { lang: o.lang } : {}),
        short: randomBytes(8).toString("base64url"),
      };
      await notes.set(inv.code, note);
      return sphinxView(inv, o.base, true, note);
    },

    async list(o) {
      const [online, sats, configuredDomain, store] = await Promise.all([
        tasksOnline(),
        deps.inviteSats(),
        deps.tasksDomain?.(),
        getStore(false),
      ]);
      const head = { sats };
      const pwaViews: InviteView[] = store
        ? (await store.list(now())).map((inv) => pwaView(inv, o.base, online, configuredDomain))
        : [];

      let why: "no_pay_credential" | "no_invites" | undefined;
      let sphinxViews: InviteView[] = [];
      if (o.channel !== "pwa") {
        let payer: Awaited<ReturnType<typeof payerOf>> | undefined;
        try {
          payer = await payerOf();
        } catch (err) {
          if (err instanceof InviteError && (err.code === "no_pay_credential" || err.code === "no_invites")) {
            why = err.code;
          } else {
            throw err;
          }
        }
        if (payer) {
          let invites: WalletInvite[] | undefined;
          try {
            invites = await payer.invites();
          } catch (err) {
            if (err instanceof LightningError && err.walletCode === NO_INVITES) {
              why = "no_invites";
            } else {
              return fromWallet(err);
            }
          }
          if (invites) {
            const noted = await notes.all();
            // An invite that has made a grant is used, whatever the daemon says: an
            // existing account redeems it in Tasks and the daemon never hears (it
            // marks `used` only for a new sign-up). Only those the daemon still
            // holds as open (or cancelled by strut on that redeem) are read.
            const taken = new Map<string, string>();
            if (deps.takenBy) {
              for (const inv of invites) {
                if (inv.status !== "ready" && inv.status !== "sending" && inv.status !== "cancelled") continue;
                const who = await deps.takenBy(inv.code).catch(() => undefined);
                if (who) taken.set(inv.code, who);
              }
            }
            sphinxViews = invites.map((inv) => {
              const v = sphinxView(inv, o.base, online, noted[inv.code]);
              const who = taken.get(inv.code);
              return who ? { ...v, status: "used" as const, takenBy: who } : v;
            });
          }
        }
      }

      let combined = [...pwaViews, ...sphinxViews];
      if (o.channel) combined = combined.filter((i) => i.channel === o.channel);
      if (o.status) combined = combined.filter((i) => i.status === o.status);
      // Newest first; items with no timestamp stay at the end in their original order.
      const sorted = combined
        .map((inv, i) => ({ inv, i }))
        .sort((a, b) => (b.inv.createdAt ?? "").localeCompare(a.inv.createdAt ?? "") || a.i - b.i)
        .map(({ inv }) => inv);
      return { invites: sorted, ...head, ...(why ? { why } : {}) };
    },

    async resolveShort(short, base, o) {
      if (!SHORT_CODE.test(short)) return { status: "expired" };
      const store = await getStore(false);
      if (store) {
        const stored = await store.getByShort(short, now());
        if (stored) {
          const [online, configuredDomain] = await Promise.all([tasksOnline(), deps.tasksDomain?.()]);
          const domain = configuredDomain ?? stored.domain;
          const { origin, customDomain } = pwaOrigin(base, domain);
          const sameCustomHost = Boolean(customDomain && o?.host && domain && o.host.toLowerCase() === domain.toLowerCase());
          const tasksLink = customDomain ? (sameCustomHost ? "/" : `${origin}/`) : publicAppLinks(base, TASKS_APP).link;
          if (stored.status === "used") return { status: "claimed", channel: "pwa", tasksLink };
          if (stored.status !== "unused" || !online) return { status: "expired" };
          const types = stored.types?.length ? stored.types : undefined;
          const singleType = types && types.length === 1 ? types[0] : undefined;
          const lang = o?.lang ?? (stored.lang as JoinLang | undefined);
          const link = pwaInvitedAppUrl(origin, stored.code, {
            customDomain,
            relative: sameCustomHost,
            createdAt: stored.createdAt,
            expiresAt: stored.expiresAt,
            type: singleType,
            types: types ?? [],
            lang,
          });
          return { status: "active", channel: "pwa", link };
        }
      }
      const noted = await notes.all();
      const code = Object.keys(noted).find((k) => noted[k]?.short === short);
      if (!code) return { status: "expired" };
      const { invites } = await this.list({ base, channel: "sphinx" });
      const inv = invites.find((i) => i.code === code);
      if (!inv) return { status: "expired" };
      if (inv.status === "used") return { status: "claimed", peelLink: publicAppLinks(base, TASKS_APP).peelLink };
      const open = inv.status === "ready" || inv.status === "sending";
      if (open && inv.link && (!inv.expiresAt || Date.parse(inv.expiresAt) > now())) {
        return { status: "active", link: inv.link };
      }
      return { status: "expired" };
    },

    cancel: cancelOrRevoke,
    revoke: cancelOrRevoke,
  };
}
