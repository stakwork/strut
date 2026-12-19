/**
 * INBOX: a minimal, durable, per-actor message store (`<dataDir>/inbox.db` on
 * `node:sqlite`) with a persistent monotonic sequence cursor across restarts,
 * `dedupeKey` upsert, and long-polling change reads (`GET /inbox`,
 * `GET /inbox/changes`).
 *
 * Every delivery bumps a durable sequence number (`seq`) stored in SQLite so
 * clients (such as Peel over `GET /rooms` + `GET /inbox/changes`) can catch up
 * cleanly after disconnects or server restarts without losing events or
 * resetting cursors.
 *
 * The table is the record; waiting is a `LiveFeed` (live-feed.ts), the same
 * notification the other feeds wait on: a long poll holds on it, gathers as
 * they do, and reads the table again. A person keeps their newest
 * `INBOX_KEEP` messages; a cursor from before the oldest one dropped reads
 * from the start with `reset: true`, as a live feed's does.
 *
 * `node:sqlite` is imported on first use, and a read opens no file that does
 * not exist yet, so a strut with no inbox traffic makes no `inbox.db`.
 * `:memory:` (`INBOX_IN_MEMORY`) is the same store in memory for tests and
 * memory-backed runs.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { FEED_MAX_WAIT_MS, LiveFeed } from "./live-feed.js";

/** The store in memory, gone with the process. */
export const INBOX_IN_MEMORY = ":memory:";
/** Default page size for `GET /inbox`. */
export const INBOX_DEFAULT_LIMIT = 50;
/** Maximum items returned by a single read. */
export const INBOX_READ_MAX = 200;
/** Longest a long-poll read may wait: the live feeds'. */
export const INBOX_MAX_WAIT_MS = FEED_MAX_WAIT_MS;
/** The messages a person keeps; past it the oldest go. */
export const INBOX_KEEP = 1_000;

export const INBOX_TITLE_MAX = 500;
export const INBOX_SUMMARY_MAX = 4_000;
export const INBOX_KEY_MAX = 256;
export const INBOX_KIND_MAX = 64;

export const INBOX_SEVERITIES = ["info", "normal", "high", "urgent"] as const;
export type InboxSeverity = (typeof INBOX_SEVERITIES)[number];

export interface InboxPointer {
  proposalId?: string | null;
  jobId?: string | null;
  session?: string | null;
  about?: string | null;
  [key: string]: unknown;
}

/** Compact wire envelope emitted on `GET /inbox`, `GET /inbox/changes`, and `GET /rooms`. */
export interface InboxEnvelope {
  id: string;
  dedupeKey?: string;
  origin?: string;
  seq: number;
  kind: string;
  severity: InboxSeverity;
  title: string;
  summary?: string;
  pointer?: InboxPointer;
  sender?: string;
  createdAt: string;
  updatedAt: string;
}

/** Full stored record including recipient actor. */
export interface InboxMessage extends InboxEnvelope {
  actor: string;
}

export interface DeliverInput {
  to: string;
  title: string;
  summary?: string;
  kind?: string;
  severity?: InboxSeverity;
  dedupeKey?: string;
  pointer?: InboxPointer;
  origin?: string;
  sender?: string;
}

export interface DeliverResult {
  message: InboxEnvelope;
  created: boolean;
}

export interface InboxListOptions {
  kind?: string;
  limit?: number;
  beforeSeq?: number;
}

export interface InboxListRead {
  messages: InboxEnvelope[];
  cursor: string;
  more?: true;
}

export interface InboxChangesOptions {
  cursor?: string;
  wait?: number;
  limit?: number;
  kind?: string;
  signal?: AbortSignal;
}

export interface InboxChangesRead {
  cursor: string;
  reset?: true;
  more?: true;
  messages: InboxEnvelope[];
}

/** Capability exposed to steps via `ctx.services.inbox`. */
export interface InboxCapability {
  deliver(input: DeliverInput): Promise<DeliverResult>;
}

export interface Inbox extends InboxCapability {
  list(actor: string, opts?: InboxListOptions): Promise<InboxListRead>;
  changes(actor: string, opts?: InboxChangesOptions): Promise<InboxChangesRead>;
  close(): Promise<void>;
}

export interface InboxOptions {
  /** Default server origin stamped when a delivery omits `origin` (e.g. `STRUT_PUBLIC_URL`). */
  origin?: string | (() => string | undefined);
  /** Hook called after each durable write (e.g. to push onto `GET /rooms`). */
  onDeliver?: (message: InboxMessage) => void;
  /** Tests shorten the long-poll gather window (the live feed's). */
  gatherMs?: number;
}

export const inboxPath = (dataDir: string): string => join(dataDir, "inbox.db");

const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function newMessageId(): string {
  return `msg_${Date.now().toString(36)}_${randomBytes(6).toString("hex")}`;
}

export function envelopeOf(msg: InboxMessage): InboxEnvelope {
  const { actor: _actor, ...env } = msg;
  return env;
}

interface RawRow {
  id: string;
  actor: string;
  dedupe_key: string | null;
  origin: string | null;
  seq: number;
  kind: string;
  severity: string;
  title: string;
  summary: string | null;
  pointer_json: string | null;
  sender: string | null;
  created_at: string;
  updated_at: string;
}

function rowToMessage(row: RawRow): InboxMessage {
  let pointer: InboxPointer | undefined;
  if (row.pointer_json) {
    try {
      const parsed = JSON.parse(row.pointer_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) pointer = parsed as InboxPointer;
    } catch {
      // Ignore corrupt pointer JSON rather than failing the whole read.
    }
  }
  const severity: InboxSeverity = (INBOX_SEVERITIES as readonly string[]).includes(row.severity)
    ? (row.severity as InboxSeverity)
    : "normal";
  return {
    id: row.id,
    actor: row.actor,
    ...(row.dedupe_key !== null ? { dedupeKey: row.dedupe_key } : {}),
    ...(row.origin !== null ? { origin: row.origin } : {}),
    seq: Number(row.seq),
    kind: row.kind,
    severity,
    title: row.title,
    ...(row.summary !== null ? { summary: row.summary } : {}),
    ...(pointer ? { pointer } : {}),
    ...(row.sender !== null ? { sender: row.sender } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** What the waiting reads are told of a delivery: enough to filter on. */
interface Ring {
  id: string;
  actor: string;
  kind: string;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS inbox_meta (
    k TEXT PRIMARY KEY,
    v INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS inbox_messages (
    id TEXT PRIMARY KEY,
    actor TEXT NOT NULL,
    dedupe_key TEXT,
    origin TEXT,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT,
    pointer_json TEXT,
    sender TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS inbox_actor_dedupe
    ON inbox_messages(actor, dedupe_key)
    WHERE dedupe_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS inbox_actor_seq
    ON inbox_messages(actor, seq);
`;

/** strut#1435 copied every proposal into its proposer's inbox (kind
 *  `proposal`, key `proposal:<id>`, no sender); proposals are read from
 *  their own feed now. Drop those copies once per store: a message of that
 *  shape delivered afterwards stays. */
function dropProposalCopies(conn: DatabaseSync): void {
  if (conn.prepare("SELECT 1 FROM inbox_meta WHERE k = 'proposal-copies-dropped'").get()) return;
  conn.exec("BEGIN IMMEDIATE");
  try {
    conn.exec("DELETE FROM inbox_messages WHERE kind = 'proposal' AND dedupe_key LIKE 'proposal:%' AND sender IS NULL");
    conn.exec("INSERT INTO inbox_meta(k, v) VALUES('proposal-copies-dropped', 1)");
    conn.exec("COMMIT");
  } catch (err) {
    conn.exec("ROLLBACK");
    throw err;
  }
}

export function createInbox(path: string, opts: InboxOptions = {}): Inbox {
  const memory = path === INBOX_IN_MEMORY;
  let db: DatabaseSync | undefined;
  let opening: Promise<DatabaseSync> | undefined;
  let closed = false;
  // The doorbell: a long poll waits here, then reads the table again.
  const bell = new LiveFeed<Ring>({ max: INBOX_KEEP, keyOf: (r) => r.id, ...(opts.gatherMs !== undefined ? { gatherMs: opts.gatherMs } : {}) });

  const defaultOrigin = (): string | undefined => {
    const raw = typeof opts.origin === "function" ? opts.origin() : opts.origin;
    const trimmed = raw?.trim().replace(/\/+$/, "");
    return trimmed || undefined;
  };

  const open = async (create: boolean): Promise<DatabaseSync | undefined> => {
    if (closed) throw new Error("inbox store is closed");
    if (db) return db;
    if (!create && !memory && !existsSync(path)) return undefined;
    if (!opening) {
      opening = (async () => {
        const { DatabaseSync } = await import("node:sqlite");
        if (!memory) {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        }
        const conn = new DatabaseSync(path);
        if (!memory) {
          try {
            chmodSync(path, 0o600);
          } catch {
            // Best-effort permissions.
          }
          conn.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
        }
        conn.exec(SCHEMA);
        dropProposalCopies(conn);
        db = conn;
        return conn;
      })();
      opening.catch(() => {
        opening = undefined;
      });
    }
    return opening;
  };

  const currentSeq = (conn: DatabaseSync | undefined): number => {
    if (!conn) return 0;
    const row = conn.prepare("SELECT v FROM inbox_meta WHERE k = 'seq'").get() as { v?: number } | undefined;
    return row?.v ? Number(row.v) : 0;
  };

  /** The newest seq dropped from `actor`'s inbox: a cursor before it missed something. */
  const droppedSeq = (conn: DatabaseSync | undefined, actor: string): number => {
    if (!conn) return 0;
    const row = conn.prepare("SELECT v FROM inbox_meta WHERE k = ?").get(`dropped:${actor}`) as { v?: number } | undefined;
    return row?.v ? Number(row.v) : 0;
  };

  const parseCursor = (raw: string | undefined, latest: number, dropped: number): { from: number; reset: boolean } => {
    if (raw === undefined || raw === "" || raw === "0") return { from: 0, reset: false };
    if (raw === "now") return { from: latest, reset: false };
    if (!/^\d+$/.test(raw)) return { from: 0, reset: true };
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0 || n > latest || n < dropped) return { from: 0, reset: true };
    return { from: n, reset: false };
  };

  const collectChanges = (
    conn: DatabaseSync | undefined,
    actor: string,
    from: number,
    reset: boolean,
    limit: number,
    kind?: string,
  ): InboxChangesRead => {
    const latest = currentSeq(conn);
    if (!conn) {
      return { cursor: "0", ...(reset ? { reset: true as const } : {}), messages: [] };
    }
    const sql = kind
      ? "SELECT * FROM inbox_messages WHERE actor = ? AND seq > ? AND kind = ? ORDER BY seq ASC LIMIT ?"
      : "SELECT * FROM inbox_messages WHERE actor = ? AND seq > ? ORDER BY seq ASC LIMIT ?";
    const rows = (
      kind
        ? conn.prepare(sql).all(actor, from, kind, limit + 1)
        : conn.prepare(sql).all(actor, from, limit + 1)
    ) as unknown as RawRow[];
    const more = rows.length > limit;
    const page = (more ? rows.slice(0, limit) : rows).map((r) => envelopeOf(rowToMessage(r)));
    const cursor = more && page.length > 0 ? String(page[page.length - 1]!.seq) : String(latest);
    return {
      cursor,
      ...(reset ? { reset: true as const } : {}),
      ...(more ? { more: true as const } : {}),
      messages: page,
    };
  };

  return {
    async deliver(input) {
      const actor = input.to.trim();
      if (!actor) throw new Error("deliver: recipient actor ('to') must be non-empty");
      const title = cut(input.title.trim(), INBOX_TITLE_MAX);
      if (!title) throw new Error("deliver: 'title' must be non-empty");
      const summary = input.summary !== undefined && input.summary.trim() !== ""
        ? cut(input.summary.trim(), INBOX_SUMMARY_MAX)
        : undefined;
      const kind = cut((input.kind ?? "alert").trim() || "alert", INBOX_KIND_MAX);
      const severity: InboxSeverity = input.severity ?? "normal";
      if (!(INBOX_SEVERITIES as readonly string[]).includes(severity)) {
        throw new Error(`deliver: invalid severity "${severity}"`);
      }
      const dedupeKey = input.dedupeKey !== undefined && input.dedupeKey.trim() !== ""
        ? cut(input.dedupeKey.trim(), INBOX_KEY_MAX)
        : undefined;
      const origin = (input.origin?.trim().replace(/\/+$/, "") || defaultOrigin()) ?? undefined;
      const sender = input.sender?.trim() || undefined;
      const pointerJson = input.pointer !== undefined ? JSON.stringify(input.pointer) : null;
      const now = new Date().toISOString();

      const conn = (await open(true))!;
      let msg: InboxMessage;
      let created: boolean;

      conn.exec("BEGIN IMMEDIATE");
      try {
        const seqRow = conn
          .prepare("INSERT INTO inbox_meta(k, v) VALUES('seq', 1) ON CONFLICT(k) DO UPDATE SET v = v + 1 RETURNING v")
          .get() as { v: number };
        const seq = Number(seqRow.v);

        const existing = dedupeKey
          ? (conn
              .prepare("SELECT id, created_at FROM inbox_messages WHERE actor = ? AND dedupe_key = ?")
              .get(actor, dedupeKey) as { id: string; created_at: string } | undefined)
          : undefined;

        if (existing) {
          conn
            .prepare(
              `UPDATE inbox_messages
                 SET origin = ?, seq = ?, kind = ?, severity = ?, title = ?, summary = ?, pointer_json = ?, sender = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(origin ?? null, seq, kind, severity, title, summary ?? null, pointerJson, sender ?? null, now, existing.id);
          msg = {
            id: existing.id,
            actor,
            ...(dedupeKey ? { dedupeKey } : {}),
            ...(origin ? { origin } : {}),
            seq,
            kind,
            severity,
            title,
            ...(summary !== undefined ? { summary } : {}),
            ...(input.pointer !== undefined ? { pointer: input.pointer } : {}),
            ...(sender ? { sender } : {}),
            createdAt: existing.created_at,
            updatedAt: now,
          };
          created = false;
        } else {
          const id = newMessageId();
          conn
            .prepare(
              `INSERT INTO inbox_messages
                (id, actor, dedupe_key, origin, seq, kind, severity, title, summary, pointer_json, sender, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(id, actor, dedupeKey ?? null, origin ?? null, seq, kind, severity, title, summary ?? null, pointerJson, sender ?? null, now, now);
          msg = {
            id,
            actor,
            ...(dedupeKey ? { dedupeKey } : {}),
            ...(origin ? { origin } : {}),
            seq,
            kind,
            severity,
            title,
            ...(summary !== undefined ? { summary } : {}),
            ...(input.pointer !== undefined ? { pointer: input.pointer } : {}),
            ...(sender ? { sender } : {}),
            createdAt: now,
            updatedAt: now,
          };
          created = true;
          // Past INBOX_KEEP the oldest go; remember the newest dropped, so a
          // cursor from before it is told to read again.
          const past = conn
            .prepare("SELECT seq FROM inbox_messages WHERE actor = ? ORDER BY seq DESC LIMIT 1 OFFSET ?")
            .get(actor, INBOX_KEEP) as { seq: number } | undefined;
          if (past) {
            conn.prepare("DELETE FROM inbox_messages WHERE actor = ? AND seq <= ?").run(actor, past.seq);
            conn
              .prepare("INSERT INTO inbox_meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = max(v, excluded.v)")
              .run(`dropped:${actor}`, past.seq);
          }
        }
        conn.exec("COMMIT");
      } catch (err) {
        try {
          conn.exec("ROLLBACK");
        } catch {
          // Ignore rollback error.
        }
        throw err;
      }

      bell.push({ id: msg.id, actor: msg.actor, kind: msg.kind });
      try {
        opts.onDeliver?.(msg);
      } catch (err) {
        console.warn("[inbox] onDeliver hook failed:", (err as Error).message);
      }

      return { message: envelopeOf(msg), created };
    },

    async list(actor, o = {}) {
      const limit = Math.min(INBOX_READ_MAX, o.limit && o.limit > 0 ? Math.floor(o.limit) : INBOX_DEFAULT_LIMIT);
      const conn = await open(false);
      const latest = currentSeq(conn);
      if (!conn) return { messages: [], cursor: "0" };

      const clauses = ["actor = ?"];
      const params: Array<string | number> = [actor];
      if (o.kind) {
        clauses.push("kind = ?");
        params.push(o.kind);
      }
      if (o.beforeSeq !== undefined && Number.isInteger(o.beforeSeq) && o.beforeSeq > 0) {
        clauses.push("seq < ?");
        params.push(o.beforeSeq);
      }
      params.push(limit + 1);

      const rows = conn
        .prepare(`SELECT * FROM inbox_messages WHERE ${clauses.join(" AND ")} ORDER BY seq DESC LIMIT ?`)
        .all(...params) as unknown as RawRow[];
      const more = rows.length > limit;
      const page = (more ? rows.slice(0, limit) : rows).map((r) => envelopeOf(rowToMessage(r)));
      return {
        messages: page,
        cursor: String(latest),
        ...(more ? { more: true as const } : {}),
      };
    },

    async changes(actor, o = {}) {
      const limit = Math.min(INBOX_READ_MAX, o.limit && o.limit > 0 ? Math.floor(o.limit) : INBOX_READ_MAX);
      const conn = await open(false);
      const latest = currentSeq(conn);
      const { from, reset } = parseCursor(o.cursor, latest, droppedSeq(conn, actor));
      const first = collectChanges(conn, actor, from, reset, limit, o.kind);
      // Taken in the same tick as the read above: nothing lands between them.
      const since = bell.cursor();
      const wait = Math.max(0, o.wait ?? 0);
      if (first.messages.length > 0 || reset || wait === 0 || o.signal?.aborted) return first;

      await bell.read({
        since,
        wait,
        filter: (r) => r.actor === actor && (!o.kind || r.kind === o.kind),
        ...(o.signal ? { signal: o.signal } : {}),
      });

      if (closed) return { cursor: String(currentSeq(db)), messages: [] };
      const afterConn = await open(false);
      return collectChanges(afterConn, actor, from, false, limit, o.kind);
    },

    async close() {
      closed = true;
      bell.wakeAll();
      if (opening) {
        try {
          await opening;
        } catch {
          // Ignore failed open during close.
        }
      }
      if (db) {
        try {
          if (!memory) db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        } catch {
          // Best-effort checkpoint.
        }
        try {
          db.close();
        } catch {
          // Ignore close error.
        }
        db = undefined;
      }
    },
  };
}
