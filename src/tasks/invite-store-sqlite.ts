/**
 * SQLite-backed Strut-native worker invites (`task_invites` + `task_invite_uses`)
 * inside `<dataDir>/tasks/tasks.db`, sharing `TaskDb` with `SqliteTaskStore` and
 * `SqliteWorkerStore`.
 *
 * `redeem` and `revoke` run inside `BEGIN IMMEDIATE` transactions with
 * `synchronous=full` and guarded `UPDATE` predicates so concurrent redemptions
 * of a single-use (or capped multi-use) invite can never exceed `max_uses`.
 */
import type { StatementSync } from "node:sqlite";
import { opt, type Row, type TaskDb } from "./db.js";
import {
  effectiveInviteStatus,
  type InviteChannel,
  type InviteRedemption,
  type InviteStore,
  type NewStoredInvite,
  type RedeemResult,
  type RevokeResult,
  type StoredInvite,
  type StoredInviteStatus,
} from "./invite-store.js";

const SCHEMA = `
create table if not exists task_invites (
  code text primary key,
  short text not null unique,
  channel text not null check (channel in ('pwa', 'sphinx')),
  status text not null check (status in ('unused', 'used', 'expired', 'revoked')),
  max_uses integer not null default 1 check (max_uses >= 1),
  use_count integer not null default 0 check (use_count >= 0),
  types text,
  created_by text,
  created_at integer not null,
  expires_at integer,
  used_by text,
  used_at integer,
  revoked_at integer,
  revoked_by text,
  label text,
  lang text,
  domain text
) strict;
create index if not exists task_invites_created on task_invites(created_at desc);

create table if not exists task_invite_uses (
  code text not null,
  actor text not null,
  used_at integer not null,
  primary key (code, actor)
) strict, without rowid;
`;

/** Creates the invite tables inside `TaskDb.migrate`. Safe to run repeatedly. */
export function inviteSchema(db: TaskDb): void {
  db.exec(SCHEMA);
}

export class SqliteInviteStore implements InviteStore {
  private readonly s: Record<string, StatementSync>;

  constructor(private readonly db: TaskDb) {
    const p = (sql: string) => db.prepare(sql);
    this.s = {
      insert: p(
        `insert into task_invites
           (code, short, channel, status, max_uses, use_count, types, created_by, created_at, expires_at, label, lang, domain)
         values (?, ?, ?, 'unused', ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      byCode: p("select * from task_invites where code = ?"),
      byShort: p("select * from task_invites where short = ?"),
      list: p("select * from task_invites order by created_at desc, code desc"),
      usesOf: p("select actor, used_at from task_invite_uses where code = ? order by used_at asc, actor asc"),
      allUses: p("select code, actor, used_at from task_invite_uses order by used_at asc, actor asc"),
      hasUse: p("select 1 from task_invite_uses where code = ? and actor = ?"),
      insertUse: p("insert into task_invite_uses (code, actor, used_at) values (?, ?, ?)"),
      redeemGuard: p(
        `update task_invites
         set use_count = use_count + 1,
             used_by = coalesce(used_by, ?),
             used_at = coalesce(used_at, ?),
             status = case when use_count + 1 >= max_uses then 'used' else status end
         where code = ?
           and status = 'unused'
           and revoked_at is null
           and use_count < max_uses
           and (expires_at is null or expires_at > ?)`,
      ),
      revokeGuard: p(
        `update task_invites
         set status = 'revoked',
             revoked_at = ?,
             revoked_by = ?
         where code = ?
           and revoked_at is null
           and status != 'used'
           and use_count < max_uses`,
      ),
    };
  }

  async create(inv: NewStoredInvite): Promise<StoredInvite> {
    return this.db.tx(() => {
      this.s.insert.run(
        inv.code,
        inv.short,
        inv.channel,
        inv.maxUses,
        inv.types?.length ? JSON.stringify(inv.types) : null,
        inv.createdBy ?? null,
        inv.createdAt,
        inv.expiresAt ?? null,
        inv.label ?? null,
        inv.lang ?? null,
        inv.domain ?? null,
      );
      return this.hydrate(this.s.byCode.get(inv.code) as Row, [], inv.createdAt);
    }, true);
  }

  async get(code: string, now = Date.now()): Promise<StoredInvite | undefined> {
    const r = this.s.byCode.get(code) as Row | undefined;
    if (!r) return undefined;
    return this.hydrate(r, this.readUses(code), now);
  }

  async getByShort(short: string, now = Date.now()): Promise<StoredInvite | undefined> {
    const r = this.s.byShort.get(short) as Row | undefined;
    if (!r) return undefined;
    const code = r.code as string;
    return this.hydrate(r, this.readUses(code), now);
  }

  async list(now = Date.now()): Promise<StoredInvite[]> {
    const rows = this.s.list.all() as Row[];
    if (!rows.length) return [];
    const byCode = new Map<string, InviteRedemption[]>();
    for (const u of this.s.allUses.all() as Row[]) {
      const code = u.code as string;
      let list = byCode.get(code);
      if (!list) byCode.set(code, (list = []));
      list.push({ actor: u.actor as string, usedAt: Number(u.used_at) });
    }
    return rows.map((r) => this.hydrate(r, byCode.get(r.code as string) ?? [], now));
  }

  async redeem(code: string, actor: string, now = Date.now()): Promise<RedeemResult> {
    return this.db.tx(() => {
      const r = this.s.byCode.get(code) as Row | undefined;
      if (!r) return { ok: false, reason: "not_found" };
      if (this.s.hasUse.get(code, actor)) {
        return { ok: true, alreadyRedeemed: true, invite: this.hydrate(r, this.readUses(code), now) };
      }
      const status = effectiveInviteStatus(
        {
          status: r.status as StoredInviteStatus,
          maxUses: Number(r.max_uses),
          useCount: Number(r.use_count),
          expiresAt: opt<number>(r.expires_at),
          revokedAt: opt<number>(r.revoked_at),
        },
        now,
      );
      if (status === "revoked") return { ok: false, reason: "revoked" };
      if (status === "used") return { ok: false, reason: "used" };
      if (status === "expired") return { ok: false, reason: "expired" };
      const res = this.s.redeemGuard.run(actor, now, code, now);
      if (Number(res.changes) !== 1) {
        const latest = this.s.byCode.get(code) as Row | undefined;
        if (!latest) return { ok: false, reason: "not_found" };
        const after = effectiveInviteStatus(
          {
            status: latest.status as StoredInviteStatus,
            maxUses: Number(latest.max_uses),
            useCount: Number(latest.use_count),
            expiresAt: opt<number>(latest.expires_at),
            revokedAt: opt<number>(latest.revoked_at),
          },
          now,
        );
        return { ok: false, reason: after === "revoked" ? "revoked" : after === "expired" ? "expired" : "used" };
      }
      this.s.insertUse.run(code, actor, now);
      const updated = this.s.byCode.get(code) as Row;
      return { ok: true, alreadyRedeemed: false, invite: this.hydrate(updated, this.readUses(code), now) };
    }, true);
  }

  async revoke(code: string, by: string | undefined, now = Date.now()): Promise<RevokeResult> {
    return this.db.tx(() => {
      const r = this.s.byCode.get(code) as Row | undefined;
      if (!r) return { ok: false, reason: "not_found" };
      if (opt<number>(r.revoked_at) !== undefined || r.status === "revoked") {
        return { ok: true, invite: this.hydrate(r, this.readUses(code), now) };
      }
      if (Number(r.use_count) >= Number(r.max_uses) || r.status === "used") {
        return { ok: false, reason: "already_used" };
      }
      const res = this.s.revokeGuard.run(now, by ?? null, code);
      if (Number(res.changes) !== 1) return { ok: false, reason: "already_used" };
      const updated = this.s.byCode.get(code) as Row;
      return { ok: true, invite: this.hydrate(updated, this.readUses(code), now) };
    }, true);
  }

  private readUses(code: string): InviteRedemption[] {
    return (this.s.usesOf.all(code) as Row[]).map((u) => ({
      actor: u.actor as string,
      usedAt: Number(u.used_at),
    }));
  }

  private hydrate(r: Row, redeemers: InviteRedemption[], now: number): StoredInvite {
    const rawTypes = opt<string>(r.types);
    const parsedTypes = rawTypes ? (JSON.parse(rawTypes) as string[]) : undefined;
    const expiresAt = opt<number>(r.expires_at);
    const usedBy = opt<string>(r.used_by);
    const usedAt = opt<number>(r.used_at);
    const revokedAt = opt<number>(r.revoked_at);
    const revokedBy = opt<string>(r.revoked_by);
    const createdBy = opt<string>(r.created_by);
    const label = opt<string>(r.label);
    const lang = opt<string>(r.lang);
    const domain = opt<string>(r.domain);
    const maxUses = Number(r.max_uses);
    const useCount = Number(r.use_count);
    const status = effectiveInviteStatus(
      { status: r.status as StoredInviteStatus, maxUses, useCount, expiresAt, revokedAt },
      now,
    );
    return {
      code: r.code as string,
      short: r.short as string,
      channel: r.channel as InviteChannel,
      status,
      maxUses,
      useCount,
      ...(parsedTypes?.length ? { types: parsedTypes } : {}),
      ...(createdBy !== undefined ? { createdBy } : {}),
      createdAt: Number(r.created_at),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(usedBy !== undefined ? { usedBy } : {}),
      ...(usedAt !== undefined ? { usedAt } : {}),
      ...(revokedAt !== undefined ? { revokedAt } : {}),
      ...(revokedBy !== undefined ? { revokedBy } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(lang !== undefined ? { lang } : {}),
      ...(domain !== undefined ? { domain } : {}),
      redeemers,
    };
  }
}
