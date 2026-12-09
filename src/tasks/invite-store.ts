/**
 * Strut-native worker invites (SQLite-backed `task_invites` + `task_invite_uses`,
 * with a memory twin here).
 *
 * Unlike Sphinx mixer invites (which live in the treasury daemon and cost sats),
 * Strut-native invites are stored in the task database itself (`tasks.db`),
 * require no Sphinx daemon call (0 sats), and enforce single-use or capped
 * multi-use redemption atomically on the server.
 */

export const INVITE_CHANNELS = ["pwa", "sphinx"] as const;
export type InviteChannel = (typeof INVITE_CHANNELS)[number];

export const STORED_INVITE_STATUSES = ["unused", "used", "expired", "revoked"] as const;
export type StoredInviteStatus = (typeof STORED_INVITE_STATUSES)[number];

export interface InviteRedemption {
  actor: string;
  usedAt: number;
}

export interface StoredInvite {
  code: string;
  short: string;
  channel: InviteChannel;
  /** Effective status computed at read time (`revoked` > `used` > `expired` > `unused`). */
  status: StoredInviteStatus;
  /** Maximum distinct workers who may redeem this invite (1 = single-use). */
  maxUses: number;
  /** Number of distinct workers who have redeemed this invite. */
  useCount: number;
  /** Ordered list of task type names this invite grants (undefined/empty = open work alone). */
  types?: string[];
  /** Actor who created this invite. */
  createdBy?: string;
  /** Epoch ms. */
  createdAt: number;
  /** Epoch ms; absent means no expiry. */
  expiresAt?: number;
  /** First worker who redeemed this invite. */
  usedBy?: string;
  /** Epoch ms when first redeemed. */
  usedAt?: number;
  /** Epoch ms when revoked by staff. */
  revokedAt?: number;
  /** Actor who revoked this invite. */
  revokedBy?: string;
  /** Optional staff label (e.g. batch name). */
  label?: string;
  /** Optional language tag. */
  lang?: string;
  /** Optional custom domain associated with this invite at creation time. */
  domain?: string;
  /** All distinct workers who redeemed this invite, in redemption order. */
  redeemers: InviteRedemption[];
}

export interface NewStoredInvite {
  code: string;
  short: string;
  channel: InviteChannel;
  maxUses: number;
  types?: string[];
  createdBy?: string;
  createdAt: number;
  expiresAt?: number;
  label?: string;
  lang?: string;
  domain?: string;
}

export type RedeemResult =
  | { ok: true; alreadyRedeemed: boolean; invite: StoredInvite }
  | { ok: false; reason: "not_found" | "used" | "expired" | "revoked" };

export type RevokeResult =
  | { ok: true; invite: StoredInvite }
  | { ok: false; reason: "not_found" | "already_used" };

/** Computes the live status of a stored invite at `now`. */
export function effectiveInviteStatus(
  inv: { status: StoredInviteStatus; maxUses: number; useCount: number; expiresAt?: number; revokedAt?: number },
  now: number,
): StoredInviteStatus {
  if (inv.revokedAt !== undefined || inv.status === "revoked") return "revoked";
  if (inv.useCount >= inv.maxUses || inv.status === "used") return "used";
  if (inv.expiresAt !== undefined && inv.expiresAt <= now) return "expired";
  return "unused";
}

export interface InviteStore {
  create(inv: NewStoredInvite): Promise<StoredInvite>;
  get(code: string, now?: number): Promise<StoredInvite | undefined>;
  getByShort(short: string, now?: number): Promise<StoredInvite | undefined>;
  /** All stored invites, newest first. */
  list(now?: number): Promise<StoredInvite[]>;
  /**
   * Atomically redeem `code` for `actor` at `now`.
   * - Idempotent for an actor who already redeemed `code`.
   * - Refuses if revoked, expired, or `useCount >= maxUses`.
   * - Transitions `status` to `"used"` when `useCount` reaches `maxUses`.
   */
  redeem(code: string, actor: string, now?: number): Promise<RedeemResult>;
  /**
   * Revoke `code` at `now` by `by`.
   * - Idempotent if already revoked.
   * - Refuses if already fully used (`already_used`).
   * - Succeeds for partially used multi-use invites, blocking any further redemptions.
   */
  revoke(code: string, by: string | undefined, now?: number): Promise<RevokeResult>;
}

/** In-memory twin of `SqliteInviteStore` with identical semantics. */
export class MemoryInviteStore implements InviteStore {
  private readonly rows = new Map<string, StoredInvite>();
  private readonly byShort = new Map<string, string>();

  async create(inv: NewStoredInvite): Promise<StoredInvite> {
    if (this.rows.has(inv.code)) throw new Error(`invite ${inv.code} already exists`);
    if (this.byShort.has(inv.short)) throw new Error(`invite short ${inv.short} already exists`);
    const record: StoredInvite = {
      code: inv.code,
      short: inv.short,
      channel: inv.channel,
      status: "unused",
      maxUses: inv.maxUses,
      useCount: 0,
      ...(inv.types?.length ? { types: [...inv.types] } : {}),
      ...(inv.createdBy ? { createdBy: inv.createdBy } : {}),
      createdAt: inv.createdAt,
      ...(inv.expiresAt !== undefined ? { expiresAt: inv.expiresAt } : {}),
      ...(inv.label ? { label: inv.label } : {}),
      ...(inv.lang ? { lang: inv.lang } : {}),
      ...(inv.domain ? { domain: inv.domain } : {}),
      redeemers: [],
    };
    this.rows.set(record.code, record);
    this.byShort.set(record.short, record.code);
    return this.snapshot(record, inv.createdAt);
  }

  async get(code: string, now = Date.now()): Promise<StoredInvite | undefined> {
    const r = this.rows.get(code);
    return r ? this.snapshot(r, now) : undefined;
  }

  async getByShort(short: string, now = Date.now()): Promise<StoredInvite | undefined> {
    const code = this.byShort.get(short);
    if (!code) return undefined;
    const r = this.rows.get(code);
    return r ? this.snapshot(r, now) : undefined;
  }

  async list(now = Date.now()): Promise<StoredInvite[]> {
    return [...this.rows.values()]
      .sort((a, b) => b.createdAt - a.createdAt || b.code.localeCompare(a.code))
      .map((r) => this.snapshot(r, now));
  }

  async redeem(code: string, actor: string, now = Date.now()): Promise<RedeemResult> {
    const r = this.rows.get(code);
    if (!r) return { ok: false, reason: "not_found" };
    if (r.redeemers.some((u) => u.actor === actor)) {
      return { ok: true, alreadyRedeemed: true, invite: this.snapshot(r, now) };
    }
    const status = effectiveInviteStatus(r, now);
    if (status === "revoked") return { ok: false, reason: "revoked" };
    if (status === "used") return { ok: false, reason: "used" };
    if (status === "expired") return { ok: false, reason: "expired" };
    r.redeemers.push({ actor, usedAt: now });
    r.useCount += 1;
    if (r.usedBy === undefined) r.usedBy = actor;
    if (r.usedAt === undefined) r.usedAt = now;
    if (r.useCount >= r.maxUses) r.status = "used";
    return { ok: true, alreadyRedeemed: false, invite: this.snapshot(r, now) };
  }

  async revoke(code: string, by: string | undefined, now = Date.now()): Promise<RevokeResult> {
    const r = this.rows.get(code);
    if (!r) return { ok: false, reason: "not_found" };
    if (r.revokedAt !== undefined || r.status === "revoked") {
      return { ok: true, invite: this.snapshot(r, now) };
    }
    if (r.useCount >= r.maxUses || r.status === "used") {
      return { ok: false, reason: "already_used" };
    }
    r.status = "revoked";
    r.revokedAt = now;
    if (by !== undefined) r.revokedBy = by;
    return { ok: true, invite: this.snapshot(r, now) };
  }

  private snapshot(r: StoredInvite, now: number): StoredInvite {
    return {
      ...r,
      status: effectiveInviteStatus(r, now),
      ...(r.types ? { types: [...r.types] } : {}),
      redeemers: r.redeemers.map((u) => ({ ...u })),
    };
  }
}
