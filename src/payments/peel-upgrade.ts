/**
 * Self-serve web-to-Peel upgrade (Phase 2).
 *
 * Lets a browser worker (`p256:…`) fund their own Sphinx invite from their
 * withdrawable earnings, reserve the balance via `ledger.reservePayout`
 * (`address: "peel-invite:<code>"`), hand off to `/public/join#…` with a
 * signed `upgrade_token`, and link their arriving Peel account (`sphinx:<key>`)
 * back to their original `p256:…` actor in `people.db` so all work history,
 * skills, XP, and remaining/pending balance carry over automatically.
 */
import { randomBytes } from "node:crypto";
import { upgradeOf, upgradeToken } from "../auth.js";
import type { People } from "../people.js";
import { publicAppLinks } from "../public-routes.js";
import { INVITE_TOKEN_DAYS, joinLink, type InviteNote, type InviteNotes } from "./invites.js";
import {
  DEFAULT_PAYOUT_SETTINGS,
  INVITE_SATS_MAX,
  ZERO_BALANCE,
  type LedgerStore,
  type Payout,
  type PayoutRefusal,
  type PayoutSettings,
} from "./ledger.js";
import { LightningError, type LightningCapability } from "./lightning.js";
import { INVITE_CODE, NO_INVITES, type InviteStatus, type Payer, type WalletInvite } from "./payer.js";
import {
  browserKeyOf,
  PAYOUT_BALANCE_MS,
  PEEL_INVITE_ADDRESS_PREFIX,
  PEEL_INVITE_PENDING,
  peelInviteCodeOf,
  walletBalanceMsat,
} from "./payouts.js";
import { TEST_PERSON_REFUSAL } from "./withdrawals.js";

export { PEEL_INVITE_ADDRESS_PREFIX, PEEL_INVITE_PENDING, peelInviteCodeOf };

/** Mixer fee held back from the worker's balance on top of the invite's starting sats. */
export const PEEL_INVITE_FEE_SATS = 10;
export const PEEL_INVITE_FEE_MSAT = PEEL_INVITE_FEE_SATS * 1000;

/** Message signed by the worker's browser P-256 key to create a Peel upgrade invite. */
export function peelUpgradeMessage(challenge: string, app: string, msat: number): string {
  return `strut-peel-upgrade:${challenge}:${app}:${msat}`;
}

/** Message signed by the worker's browser P-256 key to cancel an unredeemed Peel upgrade invite. */
export function peelUpgradeCancelMessage(challenge: string, code: string): string {
  return `strut-peel-upgrade-cancel:${challenge}:${code}`;
}

/** Build the app URL carried in `a=` of `/public/join#…`, with `upgrade_token` directly
 *  on the host shell's query string (never inside `?input=`). */
export function upgradeAppUrl(base: string, app: string, token: string): string {
  const link = publicAppLinks(base, app).link;
  return `${link}&upgrade_token=${encodeURIComponent(token)}`;
}

export type PeelUpgradeErrorCode =
  | "bad_request"
  | "unauthorized"
  | "test_person"
  | "not_browser_key"
  | "already_linked"
  | "account_has_history"
  | "no_worker_app"
  | "no_pay_credential"
  | "no_invites"
  | "unknown_invite"
  | "already_used"
  | "not_cancellable"
  | "wallet_short"
  | "wallet_unavailable"
  | "wallet_refused"
  | PayoutRefusal;

const STATUS: Record<PeelUpgradeErrorCode, 400 | 401 | 403 | 404 | 409 | 501 | 502> = {
  bad_request: 400,
  unauthorized: 401,
  test_person: 403,
  unknown_invite: 404,
  not_browser_key: 409,
  already_linked: 409,
  account_has_history: 409,
  no_worker_app: 409,
  no_pay_credential: 409,
  already_used: 409,
  not_cancellable: 409,
  wallet_short: 409,
  wallet_refused: 409,
  payouts_off: 409,
  below_minimum: 409,
  payout_out: 409,
  over_balance: 409,
  over_worker_day: 409,
  over_server_day: 409,
  no_invites: 501,
  wallet_unavailable: 502,
};

export class PeelUpgradeError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 501 | 502;
  constructor(
    readonly code: PeelUpgradeErrorCode,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(`${code}: ${message}`);
    this.name = "PeelUpgradeError";
    this.status = STATUS[code];
  }
}

export interface ActiveUpgradeInvite {
  code: string;
  status: "sending" | "ready";
  sats: number;
  msat: number;
  feeMsat: number;
  chargedMsat: number;
  app: string;
  link?: string;
  shortLink?: string;
  createdAt?: string;
}

export interface PeelUpgradeStatus {
  available: boolean;
  why?: "off" | "no_wallet" | "no_invites" | "not_browser_key" | "already_linked";
  linked: boolean;
  eligible: boolean;
  payoutOut: boolean;
  minSats: number;
  minMsat: number;
  maxSats: number;
  feeSats: number;
  feeMsat: number;
  withdrawableMsat: number;
  transferSats: number;
  transferMsat: number;
  chargedMsat: number;
  remainingMsat: number;
  active?: ActiveUpgradeInvite;
}

export interface PeelUpgradeCreated extends ActiveUpgradeInvite {
  existing: boolean;
}

export interface PeelUpgradeCancelResult {
  code: string;
  status: InviteStatus;
  refunded: boolean;
}

export interface PeelUpgradeLinkResult {
  actor: string;
  linked: boolean;
  alreadyLinked?: boolean;
  refunded?: boolean;
}

export interface PeelUpgradeDeps {
  ledger(): Promise<LedgerStore>;
  ledgerIfAny(): Promise<LedgerStore | null>;
  payer(): Promise<Payer | null>;
  lightning(): LightningCapability | null;
  publicApps(): Promise<string[]>;
  notes: InviteNotes;
  people: People;
  now?(): number;
  balanceMs?: number;
  key?(): string;
  testPerson?(actor: string): boolean;
}

export interface PeelUpgrade {
  status(actor: string, o: { base: string }): Promise<PeelUpgradeStatus>;
  create(actor: string, o: { app: string; msat: number; base: string }): Promise<PeelUpgradeCreated>;
  cancel(actor: string, o: { code: string }): Promise<PeelUpgradeCancelResult>;
  linkSession(o: { upgradeToken: string; sphinxKey: string; sphinxAddress?: string; name?: string }): Promise<PeelUpgradeLinkResult>;
}

/** Compute the net sats that would move into Peel (capped at `INVITE_SATS_MAX` and day caps). */
export function computeUpgradeSats(o: {
  withdrawableMsat: number;
  workerLeftMsat: number;
  serverLeftMsat: number;
  minSats: number;
  feeMsat?: number;
}): number {
  const fee = o.feeMsat ?? PEEL_INVITE_FEE_MSAT;
  const maxSats = Math.min(
    INVITE_SATS_MAX,
    Math.floor(Math.max(0, o.withdrawableMsat - fee) / 1000),
    Math.floor(Math.max(0, o.workerLeftMsat) / 1000),
    Math.floor(Math.max(0, o.serverLeftMsat) / 1000),
  );
  return maxSats >= o.minSats ? maxSats : 0;
}

function buildActiveView(
  inv: WalletInvite & { status: "sending" | "ready" },
  note: InviteNote,
  base: string,
  apps: string[],
): ActiveUpgradeInvite {
  const app = note.app ?? "";
  const made = inv.createdAt ? Date.parse(inv.createdAt) : NaN;
  const exp = (Number.isFinite(made) ? made : Date.now()) + INVITE_TOKEN_DAYS * 86_400_000;
  const token = note.upgradeFrom ? upgradeToken(note.upgradeFrom, inv.code, exp) : undefined;
  const link = inv.status === "ready" && inv.link && token && app && apps.includes(app) ? joinLink(base, inv.link, upgradeAppUrl(base, app, token)) : undefined;
  const shortLink = link && note.short ? `${base.replace(/\/+$/, "")}/public/i/${note.short}` : undefined;
  const msat = inv.sats * 1000;
  const chargedMsat = note.chargedMsat ?? msat + PEEL_INVITE_FEE_MSAT;
  const feeMsat = Math.max(0, chargedMsat - msat);
  return {
    code: inv.code,
    status: inv.status,
    sats: inv.sats,
    msat,
    feeMsat,
    chargedMsat,
    app,
    ...(link ? { link } : {}),
    ...(shortLink ? { shortLink } : {}),
    ...(inv.createdAt ? { createdAt: inv.createdAt } : {}),
  };
}

function fromWallet(err: unknown): never {
  if (err instanceof LightningError) {
    if (err.walletCode === NO_INVITES) throw new PeelUpgradeError("no_invites", err.message);
    if (err.walletCode === "not_found") throw new PeelUpgradeError("unknown_invite", err.message);
    if (err.code === "bad_request") throw new PeelUpgradeError("bad_request", err.message);
    if (err.code === "wallet_refused") throw new PeelUpgradeError("wallet_refused", err.message);
    throw new PeelUpgradeError("wallet_unavailable", err.message);
  }
  throw err;
}

export function createPeelUpgrade(deps: PeelUpgradeDeps): PeelUpgrade {
  const now = deps.now ?? Date.now;
  const balanceMs = deps.balanceMs ?? PAYOUT_BALANCE_MS;
  const newKey = deps.key ?? (() => randomBytes(32).toString("hex"));

  const isLinkedToSphinx = async (actor: string): Promise<boolean> =>
    (await deps.people.accountsOf(actor)).some((a) => a.kind === "sphinx");

  /** Mark an upgrade invite note revoked so its signed `upgrade_token` can no longer link an account. */
  const markRevoked = async (code: string, note: InviteNote): Promise<void> => {
    if (note.revokedAt) return;
    const latest = (await deps.notes.all())[code] ?? note;
    if (!latest.revokedAt) {
      await deps.notes.set(code, { ...latest, revokedAt: new Date(now()).toISOString() });
    }
  };

  /** Reconcile any `out` `peel-invite:` payouts for `actor` against `byCode`. */
  const reconcileActor = async (actor: string, byCode: ReadonlyMap<string, WalletInvite> | null, noted?: Record<string, InviteNote>): Promise<void> => {
    if (!byCode) return;
    const ledger = await deps.ledgerIfAny();
    if (!ledger) return;
    const out = await ledger.payouts({ worker: actor, state: "out", limit: 20 });
    for (const p of out) {
      const code = peelInviteCodeOf(p.address);
      if (!code || code === PEEL_INVITE_PENDING) continue;
      const inv = byCode.get(code);
      if (!inv) continue;
      if (inv.status === "used") {
        await ledger.payoutSettled({ key: p.key, feeMsat: p.maxFeeMsat, at: now() });
      } else if (inv.status === "cancelled" || inv.status === "failed") {
        await ledger.payoutFailed({ key: p.key, why: `Peel invite ${code} ${inv.status}`, at: now() });
        const note = noted?.[code];
        if (note) await markRevoked(code, note);
      }
    }
  };

  /** Fetch daemon invites and index by code; returns `{ byCode, why }`. */
  const loadDaemonInvites = async (): Promise<{
    payer: (Payer & Required<Pick<Payer, "invite" | "invites" | "cancelInvite">>) | null;
    byCode: Map<string, WalletInvite> | null;
    why?: "no_wallet" | "no_invites";
  }> => {
    const payer = await deps.payer();
    if (!payer) return { payer: null, byCode: null, why: "no_wallet" };
    if (!payer.invite || !payer.invites || !payer.cancelInvite) return { payer: null, byCode: null, why: "no_invites" };
    const invitePayer = payer as Payer & Required<Pick<Payer, "invite" | "invites" | "cancelInvite">>;
    try {
      const list = await invitePayer.invites();
      return { payer: invitePayer, byCode: new Map(list.map((i) => [i.code, i])) };
    } catch (err) {
      if (err instanceof LightningError && err.walletCode === NO_INVITES) return { payer: null, byCode: null, why: "no_invites" };
      return { payer: invitePayer, byCode: null };
    }
  };

  /** Find an active (`sending`/`ready`) upgrade invite for `actor`. */
  const findActive = (
    actor: string,
    noted: Record<string, InviteNote>,
    byCode: ReadonlyMap<string, WalletInvite> | null,
    base: string,
    apps: string[],
  ): ActiveUpgradeInvite | undefined => {
    if (!byCode) return undefined;
    for (const [code, note] of Object.entries(noted)) {
      if (note.upgradeFrom !== actor) continue;
      const inv = byCode.get(code);
      if (inv && (inv.status === "sending" || inv.status === "ready")) {
        return buildActiveView(inv as WalletInvite & { status: "sending" | "ready" }, note, base, apps);
      }
    }
    return undefined;
  };

  /** Cancel an unredeemed `ready` upgrade invite (if still `ready`) and settle/refund its payout. */
  const settleOrRefundInvite = async (code: string, note: InviteNote, refundWhy: string): Promise<boolean> => {
    const payer = await deps.payer();
    if (!payer?.invites || !payer.cancelInvite) return false;
    let inv: WalletInvite | undefined;
    try {
      inv = (await payer.invites()).find((i) => i.code === code);
    } catch {
      return false;
    }
    if (!inv) return false;
    const ledger = await deps.ledgerIfAny();
    const failPayout = async (why: string) => {
      if (!ledger || !note.payoutKey) return false;
      const p = await ledger.payoutOf(note.payoutKey);
      if (p?.state === "out") {
        await ledger.payoutFailed({ key: p.key, why, at: now() });
        return true;
      }
      return p?.state === "failed";
    };
    const settlePayout = async () => {
      if (!ledger || !note.payoutKey) return;
      const p = await ledger.payoutOf(note.payoutKey);
      if (p?.state === "out") await ledger.payoutSettled({ key: p.key, feeMsat: p.maxFeeMsat, at: now() });
    };
    if (inv.status === "used") {
      await settlePayout();
      return false;
    }
    if (inv.status === "cancelled" || inv.status === "failed") {
      await markRevoked(code, note);
      return failPayout(refundWhy);
    }
    if (inv.status === "ready") {
      try {
        const r = await payer.cancelInvite({ code });
        if (r.status === "cancelled" || r.status === "failed") {
          await markRevoked(code, note);
          return failPayout(refundWhy);
        }
        if (r.status === "used") await settlePayout();
      } catch (err) {
        // A 409 not_cancellable (used meanwhile) or cancel_unconfirmed is fine: sweep reconciles it.
        console.warn(`peel-upgrade invite ${code}: cancel not done:`, err instanceof Error ? err.message : err);
      }
    }
    return false;
  };

  return {
    async status(actor, o) {
      const ledger = await deps.ledgerIfAny();
      const s: PayoutSettings = ledger ? await ledger.payoutSettings() : { ...DEFAULT_PAYOUT_SETTINGS };
      const [linked, daemon, noted, apps] = await Promise.all([
        isLinkedToSphinx(actor),
        loadDaemonInvites(),
        deps.notes.all(),
        deps.publicApps(),
      ]);
      await reconcileActor(actor, daemon.byCode, noted);

      const at = now();
      const [balance, open, today] = ledger
        ? await Promise.all([
            ledger.payeeBalance(actor, { now: at }),
            ledger.payouts({ worker: actor, state: "out", limit: 1 }),
            ledger.payoutsToday({ now: at, worker: actor }),
          ])
        : [{ ...ZERO_BALANCE }, [] as Payout[], { paidMsat: 0, outMsat: 0, workerMsat: 0 }];

      const isBrowser = !!browserKeyOf(actor);
      const active = findActive(actor, noted, daemon.byCode, o.base, apps);
      const why: PeelUpgradeStatus["why"] = !isBrowser
        ? "not_browser_key"
        : linked
          ? "already_linked"
          : !s.on
            ? "off"
            : daemon.why;
      const available = !why;
      const payoutOut = open.length > 0 && !active;

      const workerLeftMsat = Math.max(0, s.workerDaySats * 1000 - (today.workerMsat ?? 0));
      const serverLeftMsat = Math.max(0, s.serverDaySats * 1000 - today.paidMsat - today.outMsat);
      const transferSats =
        available && !active && !payoutOut
          ? computeUpgradeSats({ withdrawableMsat: balance.withdrawableMsat, workerLeftMsat, serverLeftMsat, minSats: s.minSats })
          : 0;
      const transferMsat = transferSats * 1000;
      const chargedMsat = transferSats > 0 ? transferMsat + PEEL_INVITE_FEE_MSAT : 0;
      const remainingMsat = transferSats > 0 ? Math.max(0, balance.withdrawableMsat - chargedMsat) : balance.withdrawableMsat;
      const eligible = available && !active && !payoutOut && transferSats >= s.minSats;

      return {
        available,
        ...(why ? { why } : {}),
        linked,
        eligible,
        payoutOut,
        minSats: s.minSats,
        minMsat: s.minSats * 1000,
        maxSats: INVITE_SATS_MAX,
        feeSats: PEEL_INVITE_FEE_SATS,
        feeMsat: PEEL_INVITE_FEE_MSAT,
        withdrawableMsat: balance.withdrawableMsat,
        transferSats,
        transferMsat,
        chargedMsat,
        remainingMsat,
        ...(active ? { active } : {}),
      };
    },

    async create(actor, o) {
      if (deps.testPerson?.(actor)) throw new PeelUpgradeError("test_person", TEST_PERSON_REFUSAL);
      if (!browserKeyOf(actor)) {
        throw new PeelUpgradeError("not_browser_key", "only a browser-key account can upgrade to Peel");
      }
      if (!o.app || typeof o.app !== "string") {
        throw new PeelUpgradeError("bad_request", "app is required");
      }
      if (!Number.isSafeInteger(o.msat) || o.msat <= 0 || o.msat % 1000 !== 0) {
        throw new PeelUpgradeError("bad_request", "msat must be a positive whole number of sats (multiple of 1000)");
      }
      const sats = o.msat / 1000;
      if (sats > INVITE_SATS_MAX) {
        throw new PeelUpgradeError("bad_request", `upgrade transfer is capped at ${INVITE_SATS_MAX} sats`);
      }
      if (await isLinkedToSphinx(actor)) {
        throw new PeelUpgradeError("already_linked", "this account is already linked to Peel");
      }

      const [daemon, noted, apps] = await Promise.all([loadDaemonInvites(), deps.notes.all(), deps.publicApps()]);
      await reconcileActor(actor, daemon.byCode, noted);

      // Idempotent: return any active upgrade invite instead of charging again.
      const existing = findActive(actor, noted, daemon.byCode, o.base, apps);
      if (existing) return { ...existing, existing: true };

      if (!apps.includes(o.app)) {
        throw new PeelUpgradeError("no_worker_app", `${o.app} is not in the public view`);
      }

      const ledger = await deps.ledger();
      const s = await ledger.payoutSettings();
      if (!s.on) throw new PeelUpgradeError("payouts_off", "withdrawing is turned off on this server");
      if (daemon.why === "no_wallet" || !daemon.payer) {
        if (daemon.why === "no_invites") {
          throw new PeelUpgradeError("no_invites", "this server's wallet cannot make Sphinx invites: only a Sphinx daemon can");
        }
        throw new PeelUpgradeError("no_pay_credential", "this server's wallet has no pay credential: it cannot make Peel invites");
      }

      // Solvency check: wallet holds at least what every worker is owed.
      const at = now();
      const walletMsat = await walletBalanceMsat(deps.lightning(), balanceMs);
      if (walletMsat === undefined) {
        throw new PeelUpgradeError("wallet_unavailable", "this server's wallet did not say what it holds: nothing is reserved while that is not known");
      }
      const owed = await ledger.owedToWorkers({ now: at });
      if (walletMsat < owed.owedMsat) {
        throw new PeelUpgradeError("wallet_short", "this server's wallet holds less than its workers are owed: upgrades wait until it is topped up");
      }

      // Reserve the transfer sats + mixer fee atomically before asking the daemon.
      const payoutKey = newKey();
      const r = await ledger.reservePayout({
        key: payoutKey,
        worker: actor,
        address: `${PEEL_INVITE_ADDRESS_PREFIX}${PEEL_INVITE_PENDING}`,
        msat: o.msat,
        maxFeeMsat: PEEL_INVITE_FEE_MSAT,
        flatFee: true,
        at,
      });
      if (!r.ok) {
        const msg: Record<PayoutRefusal, string> = {
          payouts_off: "withdrawing is turned off on this server",
          below_minimum: `at least ${s.minSats} sats are needed to move to Peel`,
          payout_out: "a withdrawal or Peel upgrade is already in progress: one at a time",
          over_balance: "not enough withdrawable balance to cover this transfer and the mixer fee",
          over_worker_day: "that is over what one worker may withdraw in a day here",
          over_server_day: "that is over what this server pays workers in a day",
        };
        throw new PeelUpgradeError(r.reason, msg[r.reason], {
          ...(r.reason !== "payout_out" && r.reason !== "payouts_off" ? { maxMsat: r.maxMsat } : {}),
          ...(r.out ? { out: r.out } : {}),
        });
      }

      let inv: WalletInvite;
      try {
        inv = await daemon.payer.invite({ sats });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        await ledger.payoutFailed({ key: payoutKey, why: `Peel invite creation failed: ${reason}`, at: now() }).catch(() => undefined);
        return fromWallet(err);
      }

      await ledger.setPayoutAddress(payoutKey, `${PEEL_INVITE_ADDRESS_PREFIX}${inv.code}`);
      const short = randomBytes(8).toString("base64url");
      const note: InviteNote = {
        upgradeFrom: actor,
        app: o.app,
        payoutKey,
        chargedMsat: o.msat + PEEL_INVITE_FEE_MSAT,
        short,
        createdAt: inv.createdAt ?? new Date(at).toISOString(),
      };
      await deps.notes.set(inv.code, note);

      const status: "sending" | "ready" = inv.status === "sending" ? "sending" : "ready";
      return { ...buildActiveView({ ...inv, status }, note, o.base, apps), existing: false };
    },

    async cancel(actor, o) {
      if (!browserKeyOf(actor)) {
        throw new PeelUpgradeError("not_browser_key", "only a browser-key account can cancel a Peel upgrade");
      }
      if (typeof o.code !== "string" || !INVITE_CODE.test(o.code)) {
        throw new PeelUpgradeError("bad_request", "an invite's code is 1 to 128 letters, digits, - or _");
      }
      const note = (await deps.notes.all())[o.code];
      if (!note || note.upgradeFrom !== actor) {
        throw new PeelUpgradeError("unknown_invite", `no Peel upgrade invite ${o.code} for this account`);
      }
      const payer = await deps.payer();
      if (!payer) throw new PeelUpgradeError("no_pay_credential", "this server's wallet has no pay credential");
      if (!payer.cancelInvite) throw new PeelUpgradeError("no_invites", "this server's wallet cannot cancel Sphinx invites");

      let r: { code: string; status: InviteStatus };
      try {
        r = await payer.cancelInvite({ code: o.code });
      } catch (err) {
        // Reconcile if the daemon refused (e.g. already used meanwhile).
        if (err instanceof LightningError && payer.invites) {
          const current = (await payer.invites().catch(() => [])).find((i) => i.code === o.code);
          if (current?.status === "used") {
            const ledger = await deps.ledgerIfAny();
            if (ledger && note.payoutKey) {
              const p = await ledger.payoutOf(note.payoutKey);
              if (p?.state === "out") await ledger.payoutSettled({ key: p.key, feeMsat: p.maxFeeMsat, at: now() });
            }
            throw new PeelUpgradeError("already_used", "this invite was already redeemed in Peel", { status: "used" });
          }
        }
        return fromWallet(err);
      }

      const ledger = await deps.ledgerIfAny();
      if (r.status === "cancelled" || r.status === "failed") {
        await markRevoked(o.code, note);
        let refunded = false;
        if (ledger && note.payoutKey) {
          const p = await ledger.payoutOf(note.payoutKey);
          if (p?.state === "out") {
            await ledger.payoutFailed({ key: p.key, why: `Peel upgrade invite ${o.code} cancelled by worker`, at: now() });
            refunded = true;
          } else if (p?.state === "failed") {
            refunded = true;
          }
        }
        return { code: o.code, status: r.status, refunded };
      }
      if (r.status === "used") {
        if (ledger && note.payoutKey) {
          const p = await ledger.payoutOf(note.payoutKey);
          if (p?.state === "out") await ledger.payoutSettled({ key: p.key, feeMsat: p.maxFeeMsat, at: now() });
        }
        throw new PeelUpgradeError("already_used", "this invite was already redeemed in Peel", { status: "used" });
      }
      throw new PeelUpgradeError("not_cancellable", `invite ${o.code} is ${r.status} and could not be cancelled`, { status: r.status });
    },

    async linkSession(o) {
      const claims = upgradeOf(o.upgradeToken, now());
      if (!claims) {
        throw new PeelUpgradeError("unauthorized", "this upgrade link has expired or is not valid");
      }
      const { fromActor, code } = claims;
      const note = (await deps.notes.all())[code];
      if (!note || note.upgradeFrom !== fromActor) {
        throw new PeelUpgradeError("unauthorized", "this upgrade link is not valid for this invite");
      }

      const account = { kind: "sphinx", key: o.sphinxKey.toLowerCase() };
      const existingLink = await deps.people.linkOf(account);
      if (existingLink) {
        if (existingLink.actor === fromActor) {
          // Idempotent retry: this exact Peel account is already linked to `fromActor`.
          void settleOrRefundInvite(code, note, "existing Peel account linked; unused invite refunded").catch((err) =>
            console.warn(`peel-upgrade invite ${code}: background reconcile failed:`, err instanceof Error ? err.message : err),
          );
          return { actor: fromActor, linked: true, alreadyLinked: true };
        }
        throw new PeelUpgradeError("already_linked", "this Peel account is already linked to another account on this server");
      }

      // Require the invite and its payout reserve to still be active (never cancelled/failed).
      if (note.revokedAt) {
        throw new PeelUpgradeError("unauthorized", "this upgrade link has been cancelled");
      }
      const ledger = await deps.ledgerIfAny();
      if (ledger && note.payoutKey) {
        const payout = await ledger.payoutOf(note.payoutKey);
        if (payout?.state === "failed") {
          await markRevoked(code, note);
          throw new PeelUpgradeError("unauthorized", "this upgrade link has been cancelled");
        }
      }
      const payer = await deps.payer();
      if (payer?.invites) {
        let daemonList: WalletInvite[] | undefined;
        try {
          daemonList = await payer.invites();
        } catch {
          // Transient daemon error: fall back to local note/payout checks above.
        }
        if (daemonList) {
          const inv = daemonList.find((i) => i.code === code);
          if (!inv || inv.status === "cancelled" || inv.status === "failed") {
            await markRevoked(code, note);
            if (ledger && note.payoutKey) {
              const payout = await ledger.payoutOf(note.payoutKey);
              if (payout?.state === "out") {
                await ledger.payoutFailed({ key: payout.key, why: `Peel invite ${code} ${inv?.status ?? "missing"}`, at: now() });
              }
            }
            throw new PeelUpgradeError("unauthorized", "this upgrade link is no longer active");
          }
        }
      }

      // Guard against linking a second Sphinx key to an already-linked browser account.
      const existingAccounts = await deps.people.accountsOf(fromActor);
      if (existingAccounts.some((a) => a.kind === "sphinx" && a.key !== account.key)) {
        throw new PeelUpgradeError("already_linked", "this browser account is already linked to another Peel account");
      }

      // Guard against overwriting an existing Peel account that already has earnings or payouts here.
      const ownActor = `secp:${account.key.slice(2)}`;
      if (ledger) {
        const [earned, bal, outs] = await Promise.all([
          ledger.payeeEarned(ownActor),
          ledger.payeeBalance(ownActor, { now: now() }),
          ledger.payouts({ worker: ownActor, limit: 1 }),
        ]);
        if (earned > 0 || bal.totalMsat > 0 || outs.length > 0) {
          await settleOrRefundInvite(code, note, "refused: Peel account already has history on this server").catch(() => undefined);
          throw new PeelUpgradeError("account_has_history", "this Peel account already has earnings or work history on this server");
        }
      }

      // Link sphinx:<pubkey> → p256:<hex>.
      await deps.people.link(account, fromActor, {
        ...(o.sphinxAddress ? { address: o.sphinxAddress } : {}),
        ...(o.name ? { name: o.name } : {}),
      });

      // Run invite settle/cancel in the background (matching invites.ts `take()`):
      // on a brand-new Peel signup, the daemon may still report `ready` until
      // the contact-add arrives, and `cancelInvite` can wait up to 20s before
      // answering `cancel_unconfirmed`. Running in the background keeps sign-in
      // instant while still refunding unused invites for existing Peel accounts.
      void settleOrRefundInvite(code, note, "existing Peel account linked; unused invite refunded").catch((err) =>
        console.warn(`peel-upgrade invite ${code}: background reconcile failed:`, err instanceof Error ? err.message : err),
      );
      return { actor: fromActor, linked: true };
    },
  };
}
