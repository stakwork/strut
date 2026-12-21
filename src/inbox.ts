/**
 * INBOX: durable, per-actor message store backed natively by `StrutMessage`
 * nodes in Strut's knowledge graph (both Neo4j and LadybugDB via `Dialect` +
 * `NodeWriter`/`EdgeWriter`), with a pure in-memory fallback when no graph
 * backend is configured (e.g. `STRUT_WORKSPACE_BACKEND=fs` unit tests).
 *
 * Every delivery or update bumps a monotonic sequence number (`seq`) stored on
 * `StrutMessage` so clients (such as Peel over `GET /rooms` + `GET /inbox/changes`)
 * can catch up cleanly after disconnects or server restarts without losing
 * events or resetting cursors.
 *
 * `StrutMessage` carries `embed: false`, `untyped_search: false`, and starts
 * with `Strut` (`isQuietType`), so raw inbox traffic stays out of semantic
 * memory search and global `/graph/changes` while connecting to people, senders,
 * and work items through typed `FOR`, `FROM`, and `ABOUT` edges.
 *
 * Long-polling waits on a `LiveFeed` (`live-feed.ts`) used strictly as a
 * doorbell: a woken read queries the graph again. A person keeps their newest
 * `INBOX_KEEP` live messages; older messages are soft-deleted and their max
 * `seq` acts as the dropped watermark so stale cursors receive `reset: true`.
 */
import { randomBytes } from "node:crypto";
import type { GraphBackend } from "./graph/backend.js";
import type { GraphTx, Params, Row } from "./graph/engine.js";
import { personNode } from "./graph/projector.js";
import type { PeopleReader } from "./people.js";
import { FEED_MAX_WAIT_MS, LiveFeed } from "./live-feed.js";

/** Sentinel for an in-memory inbox (no graph backend). */
export const INBOX_IN_MEMORY = ":memory:";
/** Default page size for `GET /inbox`. */
export const INBOX_DEFAULT_LIMIT = 50;
/** Maximum items returned by a single read. */
export const INBOX_READ_MAX = 200;
/** Longest a long-poll read may wait: the live feeds'. */
export const INBOX_MAX_WAIT_MS = FEED_MAX_WAIT_MS;
/** The messages a person keeps; past it the oldest are soft-deleted. */
export const INBOX_KEEP = 1_000;

export const INBOX_TITLE_MAX = 500;
export const INBOX_SUMMARY_MAX = 4_000;
export const INBOX_KEY_MAX = 256;
export const INBOX_KIND_MAX = 64;

export const INBOX_SEVERITIES = ["info", "normal", "high", "urgent"] as const;
export type InboxSeverity = (typeof INBOX_SEVERITIES)[number];

export const MESSAGE_URGENCIES = ["fyi", "action", "urgent"] as const;
export type MessageUrgency = (typeof MESSAGE_URGENCIES)[number];

export const MESSAGE_STATUSES = ["scheduled", "open", "snoozed", "done", "archived"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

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

/** Full stored record including recipient actor (backward-compatible alias base). */
export interface InboxMessage extends InboxEnvelope {
  actor: string;
}

/** Full graph-native message record returned by `get`, `update`, `PATCH /inbox/:id`, and `message/*` steps. */
export interface MessageRecord extends InboxMessage {
  urgency: MessageUrgency;
  status: MessageStatus;
  senderKind: string;
  senderId: string;
  senderActor?: string;
  senderPackage?: string;
  originId?: string;
  priorityScore?: number;
  tags?: string[];
  meta?: Record<string, unknown>;
  deliverAt?: string;
  deliveredAt?: string;
  snoozeUntil?: string;
  readAt?: string;
  resolvedAt?: string;
  replyKind?: string;
  replyTarget?: string;
  draftReply?: string;
}

export interface DeliverInput {
  to: string;
  title: string;
  summary?: string;
  kind?: string;
  severity?: InboxSeverity;
  urgency?: MessageUrgency;
  status?: MessageStatus;
  dedupeKey?: string;
  pointer?: InboxPointer;
  origin?: string;
  originId?: string;
  sender?: string;
  senderKind?: string;
  senderId?: string;
  senderPackage?: string;
  priorityScore?: number;
  tags?: string[];
  meta?: Record<string, unknown>;
  deliverAt?: string;
  snoozeUntil?: string;
  replyKind?: string;
  replyTarget?: string;
  draftReply?: string;
  /** Additional graph node ref_ids to link via `StrutMessage -[ABOUT]-> Thing`. */
  aboutRefIds?: string[];
}

export interface DeliverResult {
  message: InboxEnvelope;
  created: boolean;
}

export interface InboxListOptions {
  kind?: string;
  status?: MessageStatus;
  origin?: string;
  unreadOnly?: boolean;
  limit?: number;
  beforeSeq?: number;
}

export interface InboxListRead {
  messages: InboxEnvelope[];
  cursor: string;
  more?: true;
}

export interface MessageListRead {
  messages: MessageRecord[];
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

export interface InboxUpdateInput {
  status?: MessageStatus;
  urgency?: MessageUrgency;
  severity?: InboxSeverity;
  readAt?: string | null;
  resolvedAt?: string | null;
  snoozeUntil?: string | null;
  priorityScore?: number | null;
  tags?: string[] | null;
  /** Merged into existing `meta` (keys set to `null` are removed) unless `metaReplace: true`. */
  meta?: Record<string, unknown>;
  metaReplace?: boolean;
  title?: string;
  summary?: string | null;
  pointer?: InboxPointer | null;
  replyKind?: string | null;
  replyTarget?: string | null;
  draftReply?: string | null;
}

/** Capability exposed to steps via `ctx.services.inbox`. */
export interface InboxCapability {
  deliver(input: DeliverInput): Promise<DeliverResult>;
  list(actor: string, opts?: InboxListOptions): Promise<InboxListRead>;
  listRecords(actor: string, opts?: InboxListOptions): Promise<MessageListRead>;
  get(actor: string, id: string): Promise<MessageRecord | null>;
  update(actor: string, id: string, patch: InboxUpdateInput): Promise<MessageRecord | null>;
}

export interface Inbox extends InboxCapability {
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
  /** Maximum live messages kept per recipient (default `INBOX_KEEP`). */
  keep?: number;
  /** Optional people directory for `StrutMessage -[FOR|FROM]-> Person` names. */
  people?: PeopleReader;
}

export type InboxSource = GraphBackend | typeof INBOX_IN_MEMORY | undefined;

const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function newMessageId(): string {
  return `msg_${Date.now().toString(36)}_${randomBytes(6).toString("hex")}`;
}

export function severityToUrgency(severity: InboxSeverity): MessageUrgency {
  switch (severity) {
    case "urgent":
      return "urgent";
    case "high":
      return "action";
    case "info":
    case "normal":
    default:
      return "fyi";
  }
}

export function urgencyToSeverity(urgency: string | undefined, metaSeverity?: unknown): InboxSeverity {
  if (typeof metaSeverity === "string" && (INBOX_SEVERITIES as readonly string[]).includes(metaSeverity)) {
    return metaSeverity as InboxSeverity;
  }
  switch (urgency) {
    case "urgent":
      return "urgent";
    case "action":
      return "high";
    case "fyi":
    default:
      return "normal";
  }
}

export function envelopeOf(msg: InboxMessage): InboxEnvelope {
  return {
    id: msg.id,
    ...(msg.dedupeKey !== undefined ? { dedupeKey: msg.dedupeKey } : {}),
    ...(msg.origin !== undefined ? { origin: msg.origin } : {}),
    seq: msg.seq,
    kind: msg.kind,
    severity: msg.severity,
    title: msg.title,
    ...(msg.summary !== undefined ? { summary: msg.summary } : {}),
    ...(msg.pointer !== undefined ? { pointer: msg.pointer } : {}),
    ...(msg.sender !== undefined ? { sender: msg.sender } : {}),
    createdAt: msg.createdAt,
    updatedAt: msg.updatedAt,
  };
}

/** What the waiting reads are told of a delivery or update: enough to filter on. */
interface Ring {
  id: string;
  actor: string;
  kind: string;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore corrupt JSON rather than failing the read.
  }
  return undefined;
}

function epochMsToIso(v: unknown, fallback: string): string {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return new Date(v).toISOString();
  if (typeof v === "bigint") return new Date(Number(v)).toISOString();
  if (typeof v === "string" && v) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return new Date(n).toISOString();
    return v;
  }
  return fallback;
}

function epochSecToIso(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  const n = typeof v === "bigint" ? Number(v) : Number(v);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  // Normalize ms vs seconds defensively.
  const ms = n > 1e12 ? n : n * 1000;
  return new Date(ms).toISOString();
}

function isoToEpochSec(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`invalid timestamp "${iso}"`);
  return Math.floor(ms / 1000);
}

function parseCursor(raw: string | undefined, latest: number, dropped: number): { from: number; reset: boolean } {
  if (raw === undefined || raw === "" || raw === "0") return { from: 0, reset: false };
  if (raw === "now") return { from: latest, reset: false };
  if (!/^\d+$/.test(raw)) return { from: 0, reset: true };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || n > latest || n < dropped) return { from: 0, reset: true };
  return { from: n, reset: false };
}

function normalizeDeliver(input: DeliverInput, defaultOrigin: () => string | undefined) {
  const actor = input.to.trim();
  if (!actor) throw new Error("deliver: recipient actor ('to') must be non-empty");
  const title = cut(input.title.trim(), INBOX_TITLE_MAX);
  if (!title) throw new Error("deliver: 'title' must be non-empty");
  const summary =
    input.summary !== undefined && input.summary.trim() !== ""
      ? cut(input.summary.trim(), INBOX_SUMMARY_MAX)
      : undefined;
  const kind = cut((input.kind ?? "alert").trim() || "alert", INBOX_KIND_MAX);
  const severity: InboxSeverity = input.severity ?? (input.urgency ? urgencyToSeverity(input.urgency) : "normal");
  if (!(INBOX_SEVERITIES as readonly string[]).includes(severity)) {
    throw new Error(`deliver: invalid severity "${severity}"`);
  }
  const urgency: MessageUrgency = input.urgency ?? severityToUrgency(severity);
  if (!(MESSAGE_URGENCIES as readonly string[]).includes(urgency)) {
    throw new Error(`deliver: invalid urgency "${urgency}"`);
  }
  const status: MessageStatus = input.status ?? "open";
  if (!(MESSAGE_STATUSES as readonly string[]).includes(status)) {
    throw new Error(`deliver: invalid status "${status}"`);
  }
  const dedupeKey =
    input.dedupeKey !== undefined && input.dedupeKey.trim() !== ""
      ? cut(input.dedupeKey.trim(), INBOX_KEY_MAX)
      : undefined;
  const origin = (input.origin?.trim().replace(/\/+$/, "") || defaultOrigin()) ?? undefined;
  const originId = input.originId?.trim() || undefined;
  const senderActor = input.sender?.trim() || undefined;
  const senderKind = input.senderKind?.trim() || (senderActor ? "person" : "system");
  const senderId = input.senderId?.trim() || senderActor || "system";
  const senderPackage = input.senderPackage?.trim() || undefined;
  const priorityScore =
    typeof input.priorityScore === "number" && Number.isFinite(input.priorityScore) ? input.priorityScore : undefined;
  const tags = Array.isArray(input.tags) ? input.tags.map((t) => String(t).trim()).filter(Boolean) : undefined;
  const meta: Record<string, unknown> = { ...(input.meta ?? {}), severity };

  return {
    actor,
    title,
    summary,
    kind,
    severity,
    urgency,
    status,
    dedupeKey,
    origin,
    originId,
    senderActor,
    senderKind,
    senderId,
    senderPackage,
    priorityScore,
    tags,
    meta,
    pointer: input.pointer,
    deliverAt: input.deliverAt,
    snoozeUntil: input.snoozeUntil,
    replyKind: input.replyKind?.trim() || undefined,
    replyTarget: input.replyTarget?.trim() || undefined,
    draftReply: input.draftReply,
    aboutRefIds: input.aboutRefIds,
  };
}

function mergeMeta(
  existing: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | undefined,
  replace?: boolean,
): Record<string, unknown> | undefined {
  if (!patch) return existing;
  const next: Record<string, unknown> = replace ? {} : { ...(existing ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) delete next[k];
    else next[k] = v;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

// ── Graph-backed inbox (`StrutMessage` on Neo4j & LadybugDB) ────────────────

const MESSAGE_FIELDS = [
  "ref_id",
  "recipient",
  "message_key",
  "dedupe_key",
  "title",
  "body",
  "urgency",
  "kind",
  "message_status",
  "deliver_at",
  "delivered_at",
  "snooze_until",
  "read_at",
  "resolved_at",
  "sender_kind",
  "sender_id",
  "sender_actor",
  "sender_package",
  "origin_peer",
  "origin_id",
  "priority_score",
  "message_tags",
  "refs_json",
  "meta_json",
  "reply_kind",
  "reply_target",
  "draft_reply",
  "seq",
  "created_at",
  "updated_at",
] as const;

function graphRowToRecord(raw: Record<string, unknown>): MessageRecord {
  const nowFallback = new Date().toISOString();
  const meta = parseJsonObject(raw["meta_json"]);
  const pointer = parseJsonObject(raw["refs_json"]) as InboxPointer | undefined;
  const urgencyRaw = typeof raw["urgency"] === "string" ? raw["urgency"] : "fyi";
  const urgency: MessageUrgency = (MESSAGE_URGENCIES as readonly string[]).includes(urgencyRaw)
    ? (urgencyRaw as MessageUrgency)
    : "fyi";
  const severity = urgencyToSeverity(urgency, meta?.["severity"]);
  const statusRaw = typeof raw["message_status"] === "string" ? raw["message_status"] : "open";
  const status: MessageStatus = (MESSAGE_STATUSES as readonly string[]).includes(statusRaw)
    ? (statusRaw as MessageStatus)
    : "open";
  const senderKind = typeof raw["sender_kind"] === "string" && raw["sender_kind"] ? raw["sender_kind"] : "system";
  const senderId = typeof raw["sender_id"] === "string" && raw["sender_id"] ? raw["sender_id"] : "system";
  const senderActor = typeof raw["sender_actor"] === "string" && raw["sender_actor"] ? raw["sender_actor"] : undefined;
  const sender = senderActor ?? (senderKind !== "system" && senderId !== "system" ? senderId : undefined);
  const createdAt = epochMsToIso(raw["created_at"], nowFallback);
  const updatedAt = epochMsToIso(raw["updated_at"], createdAt);
  const tags = Array.isArray(raw["message_tags"])
    ? (raw["message_tags"] as unknown[]).map(String).filter(Boolean)
    : undefined;
  const deliverAt = epochSecToIso(raw["deliver_at"]);
  const deliveredAt = epochSecToIso(raw["delivered_at"]);
  const snoozeUntil = epochSecToIso(raw["snooze_until"]);
  const readAt = epochSecToIso(raw["read_at"]);
  const resolvedAt = epochSecToIso(raw["resolved_at"]);

  return {
    id: String(raw["ref_id"]),
    actor: String(raw["recipient"]),
    ...(typeof raw["dedupe_key"] === "string" && raw["dedupe_key"] ? { dedupeKey: raw["dedupe_key"] } : {}),
    ...(typeof raw["origin_peer"] === "string" && raw["origin_peer"] ? { origin: raw["origin_peer"] } : {}),
    ...(typeof raw["origin_id"] === "string" && raw["origin_id"] ? { originId: raw["origin_id"] } : {}),
    seq: Number(raw["seq"] ?? 0),
    kind: typeof raw["kind"] === "string" && raw["kind"] ? raw["kind"] : "alert",
    severity,
    urgency,
    status,
    title: String(raw["title"] ?? ""),
    ...(typeof raw["body"] === "string" && raw["body"] !== "" ? { summary: raw["body"] } : {}),
    ...(pointer ? { pointer } : {}),
    ...(sender ? { sender } : {}),
    senderKind,
    senderId,
    ...(senderActor ? { senderActor } : {}),
    ...(typeof raw["sender_package"] === "string" && raw["sender_package"]
      ? { senderPackage: raw["sender_package"] }
      : {}),
    ...(typeof raw["priority_score"] === "number" && Number.isFinite(raw["priority_score"])
      ? { priorityScore: raw["priority_score"] }
      : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(meta ? { meta } : {}),
    ...(deliverAt ? { deliverAt } : {}),
    ...(deliveredAt ? { deliveredAt } : {}),
    ...(snoozeUntil ? { snoozeUntil } : {}),
    ...(readAt ? { readAt } : {}),
    ...(resolvedAt ? { resolvedAt } : {}),
    ...(typeof raw["reply_kind"] === "string" && raw["reply_kind"] ? { replyKind: raw["reply_kind"] } : {}),
    ...(typeof raw["reply_target"] === "string" && raw["reply_target"] ? { replyTarget: raw["reply_target"] } : {}),
    ...(typeof raw["draft_reply"] === "string" && raw["draft_reply"] ? { draftReply: raw["draft_reply"] } : {}),
    createdAt,
    updatedAt,
  };
}

function createGraphInbox(backend: GraphBackend, opts: InboxOptions = {}): Inbox {
  const keep = opts.keep ?? INBOX_KEEP;
  const bell = new LiveFeed<Ring>({
    max: Math.max(keep, INBOX_KEEP),
    keyOf: (r) => r.id,
    ...(opts.gatherMs !== undefined ? { gatherMs: opts.gatherMs } : {}),
  });
  let closed = false;
  let seqCache: number | undefined;
  let writeChain: Promise<unknown> = Promise.resolve();

  const d = backend.dialect;
  const ns = backend.namespace;
  const projection = d.project("m", MESSAGE_FIELDS);

  const defaultOrigin = (): string | undefined => {
    const raw = typeof opts.origin === "function" ? opts.origin() : opts.origin;
    const trimmed = raw?.trim().replace(/\/+$/, "");
    return trimmed || undefined;
  };

  const withWriteLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(fn, fn);
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const readMaxSeq = async (runner: { run(c: string, p?: Params): Promise<Row[]> }): Promise<number> => {
    const rows = await runner.run(
      `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns" })} RETURN max(m.seq) AS maxSeq`,
      { ns },
    );
    const v = rows[0]?.["maxSeq"];
    return v === null || v === undefined ? 0 : Number(v);
  };

  const currentSeq = async (): Promise<number> => {
    if (seqCache !== undefined) return seqCache;
    const max = await readMaxSeq({ run: (c, p) => backend.query(c, p) });
    if (seqCache === undefined || max > seqCache) seqCache = max;
    return seqCache;
  };

  const droppedSeq = async (actor: string): Promise<number> => {
    const rows = await backend.query(
      `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", recipient: "$actor" })}
       WHERE m.deleted_at IS NOT NULL
       RETURN max(m.seq) AS dropped`,
      { ns, actor },
    );
    const v = rows[0]?.["dropped"];
    return v === null || v === undefined ? 0 : Number(v);
  };

  const readByRefId = async (tx: GraphTx, refId: string): Promise<MessageRecord | null> => {
    const rows = await tx.run(
      `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", ref_id: "$id" })}
       WHERE ${d.live("m")}
       RETURN ${projection} AS m LIMIT 1`,
      { ns, id: refId },
    );
    const m = rows[0]?.["m"] as Record<string, unknown> | undefined;
    return m ? graphRowToRecord(m) : null;
  };

  const linkMessageEdges = async (
    msgRefId: string,
    actor: string,
    norm: ReturnType<typeof normalizeDeliver>,
  ): Promise<void> => {
    // 1. FOR -> Person (recipient)
    try {
      const recipientRef = await personNode(backend, actor, opts.people);
      if (recipientRef) {
        await backend.edges.write({ edge: "FOR", source_ref_id: msgRefId, target_ref_id: recipientRef });
      }
    } catch {
      // Best-effort: never fail delivery if Person schema is foreign or unavailable.
    }

    // 2. FROM -> Thing (sender: Person, StrutWorkflow, or StrutApp)
    try {
      let senderRef: string | null = null;
      if (norm.senderActor) {
        senderRef = await personNode(backend, norm.senderActor, opts.people);
      } else if (norm.senderKind === "workflow" && norm.senderId) {
        const rows = await backend.query(
          `MATCH ${d.node("w", "StrutWorkflow", { namespace: "$ns", name: "$name" })} WHERE ${d.live("w")} RETURN w.ref_id AS ref_id LIMIT 1`,
          { ns, name: norm.senderId },
        );
        senderRef = typeof rows[0]?.["ref_id"] === "string" ? (rows[0]["ref_id"] as string) : null;
      } else if (norm.senderKind === "app" && norm.senderId) {
        const rows = await backend.query(
          `MATCH ${d.node("a", "StrutApp", { namespace: "$ns", name: "$name" })} WHERE ${d.live("a")} RETURN a.ref_id AS ref_id LIMIT 1`,
          { ns, name: norm.senderId },
        );
        senderRef = typeof rows[0]?.["ref_id"] === "string" ? (rows[0]["ref_id"] as string) : null;
      }
      if (senderRef) {
        await backend.edges.write({ edge: "SENT_BY", source_ref_id: msgRefId, target_ref_id: senderRef });
      }
    } catch {
      // Best-effort.
    }

    // 3. ABOUT -> Thing (explicit aboutRefIds, pointer.about, pointer.jobId, pointer.proposalId)
    try {
      const targets = new Set<string>();
      for (const id of norm.aboutRefIds ?? []) {
        if (typeof id === "string" && id.trim()) targets.add(id.trim());
      }
      if (typeof norm.pointer?.about === "string" && norm.pointer.about.trim()) {
        targets.add(norm.pointer.about.trim());
      }
      if (typeof norm.pointer?.jobId === "string" && norm.pointer.jobId.trim()) {
        const rows = await backend.query(
          `MATCH ${d.node("j", "StrutJob", { namespace: "$ns", job_id: "$jobId" })} WHERE ${d.live("j")} RETURN j.ref_id AS ref_id LIMIT 1`,
          { ns, jobId: norm.pointer.jobId.trim() },
        );
        if (typeof rows[0]?.["ref_id"] === "string") targets.add(rows[0]["ref_id"] as string);
      }
      if (typeof norm.pointer?.proposalId === "string" && norm.pointer.proposalId.trim()) {
        const rows = await backend.query(
          `MATCH ${d.node("p", "StrutProposal", { namespace: "$ns", proposal_id: "$pid" })} WHERE ${d.live("p")} RETURN p.ref_id AS ref_id LIMIT 1`,
          { ns, pid: norm.pointer.proposalId.trim() },
        );
        if (typeof rows[0]?.["ref_id"] === "string") targets.add(rows[0]["ref_id"] as string);
      }
      for (const targetRef of targets) {
        try {
          await backend.edges.write({ edge: "ABOUT", source_ref_id: msgRefId, target_ref_id: targetRef });
        } catch {
          // Target node may not exist in this graph; skip cleanly.
        }
      }
    } catch {
      // Best-effort.
    }
  };

  const queryRecords = async (actor: string, o: InboxListOptions = {}): Promise<MessageListRead> => {
    const limit = Math.min(INBOX_READ_MAX, o.limit && o.limit > 0 ? Math.floor(o.limit) : INBOX_DEFAULT_LIMIT);
    const latest = await currentSeq();
    const where: string[] = [d.live("m")];
    const params: Params = { ns, actor, limit: limit + 1 };
    if (o.kind) {
      where.push("m.kind = $kind");
      params["kind"] = o.kind;
    }
    if (o.status) {
      where.push("m.message_status = $status");
      params["status"] = o.status;
    }
    if (o.origin) {
      where.push("m.origin_peer = $origin");
      params["origin"] = o.origin.trim().replace(/\/+$/, "");
    }
    if (o.unreadOnly) {
      where.push("m.read_at IS NULL");
    }
    if (o.beforeSeq !== undefined && Number.isInteger(o.beforeSeq) && o.beforeSeq > 0) {
      where.push("m.seq < $beforeSeq");
      params["beforeSeq"] = o.beforeSeq;
    }
    const rows = await backend.query(
      `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", recipient: "$actor" })}
       WHERE ${where.join(" AND ")}
       RETURN ${projection} AS m
       ORDER BY m.seq DESC
       LIMIT ${limit + 1}`,
      params,
    );
    const more = rows.length > limit;
    const page = (more ? rows.slice(0, limit) : rows).map((r) => graphRowToRecord(r["m"] as Record<string, unknown>));
    return {
      messages: page,
      cursor: String(latest),
      ...(more ? { more: true as const } : {}),
    };
  };

  const collectChanges = async (
    actor: string,
    from: number,
    reset: boolean,
    limit: number,
    kind?: string,
  ): Promise<InboxChangesRead> => {
    const latest = await currentSeq();
    const where: string[] = [d.live("m"), "m.seq > $from"];
    const params: Params = { ns, actor, from };
    if (kind) {
      where.push("m.kind = $kind");
      params["kind"] = kind;
    }
    const rows = await backend.query(
      `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", recipient: "$actor" })}
       WHERE ${where.join(" AND ")}
       RETURN ${projection} AS m
       ORDER BY m.seq ASC
       LIMIT ${limit + 1}`,
      params,
    );
    const more = rows.length > limit;
    const page = (more ? rows.slice(0, limit) : rows).map((r) =>
      envelopeOf(graphRowToRecord(r["m"] as Record<string, unknown>)),
    );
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
      if (closed) throw new Error("inbox store is closed");
      const norm = normalizeDeliver(input, defaultOrigin);
      const messageKey = norm.dedupeKey ? `dedupe:${norm.dedupeKey}` : `id:${newMessageId()}`;
      const nowSec = Math.floor(Date.now() / 1000);

      const { record, created } = await withWriteLock(async () => {
        if (closed) throw new Error("inbox store is closed");
        return backend.tx(async (tx) => {
          if (seqCache === undefined) seqCache = await readMaxSeq(tx);
          const seq = ++seqCache;

          let existingMeta: Record<string, unknown> | undefined;
          let existingRef: string | undefined;
          if (norm.dedupeKey) {
            const found = await tx.run(
              `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", recipient: "$actor", message_key: "$mk" })}
               WHERE ${d.live("m")}
               RETURN m.ref_id AS ref_id, m.meta_json AS meta_json LIMIT 1`,
              { ns, actor: norm.actor, mk: messageKey },
            );
            if (typeof found[0]?.["ref_id"] === "string") {
              existingRef = found[0]["ref_id"] as string;
              existingMeta = parseJsonObject(found[0]["meta_json"]);
            }
          }

          const mergedMeta = mergeMeta(existingMeta, norm.meta);
          const data: Record<string, unknown> = {
            recipient: norm.actor,
            message_key: messageKey,
            title: norm.title,
            urgency: norm.urgency,
            kind: norm.kind,
            message_status: norm.status,
            delivered_at: nowSec,
            sender_kind: norm.senderKind,
            sender_id: norm.senderId,
            seq,
            ...(norm.dedupeKey !== undefined ? { dedupe_key: norm.dedupeKey } : {}),
            ...(norm.summary !== undefined ? { body: norm.summary } : {}),
            ...(norm.senderActor !== undefined ? { sender_actor: norm.senderActor } : {}),
            ...(norm.senderPackage !== undefined ? { sender_package: norm.senderPackage } : {}),
            ...(norm.origin !== undefined ? { origin_peer: norm.origin } : {}),
            ...(norm.originId !== undefined ? { origin_id: norm.originId } : {}),
            ...(norm.priorityScore !== undefined ? { priority_score: norm.priorityScore } : {}),
            ...(norm.tags !== undefined ? { message_tags: norm.tags } : {}),
            ...(norm.pointer !== undefined ? { refs_json: JSON.stringify(norm.pointer) } : {}),
            ...(mergedMeta !== undefined ? { meta_json: JSON.stringify(mergedMeta) } : {}),
            ...(norm.deliverAt !== undefined ? { deliver_at: isoToEpochSec(norm.deliverAt) } : {}),
            ...(norm.snoozeUntil !== undefined ? { snooze_until: isoToEpochSec(norm.snoozeUntil) } : {}),
            ...(norm.replyKind !== undefined ? { reply_kind: norm.replyKind } : {}),
            ...(norm.replyTarget !== undefined ? { reply_target: norm.replyTarget } : {}),
            ...(norm.draftReply !== undefined ? { draft_reply: norm.draftReply } : {}),
          };

          const writeRes = await backend.nodes.write({ type: "StrutMessage", data }, "upsert", { tx });
          const isCreated = writeRes.outcome === "created" || !existingRef;

          // Clear optional fields that were omitted on an in-place dedupeKey upsert so wire output matches.
          if (!isCreated) {
            const remove: string[] = [];
            if (norm.summary === undefined) remove.push("body");
            if (norm.pointer === undefined) remove.push("refs_json");
            if (norm.senderActor === undefined) remove.push("sender_actor");
            if (norm.origin === undefined) remove.push("origin_peer");
            if (remove.length > 0) {
              await backend.nodes.update(writeRes.ref_id, { remove }, { tx });
            }
          }

          const stored = await readByRefId(tx, writeRes.ref_id);
          if (!stored) throw new Error(`deliver: failed to read back StrutMessage ${writeRes.ref_id}`);

          // Trim oldest messages beyond `keep` for this recipient (soft-delete preserves seq watermark).
          if (isCreated && keep > 0) {
            const cutoffRows = await tx.run(
              `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", recipient: "$actor" })}
               WHERE ${d.live("m")}
               RETURN m.seq AS seq
               ORDER BY m.seq DESC
               SKIP ${Math.floor(keep)}
               LIMIT 1`,
              { ns, actor: norm.actor },
            );
            const cutoff = cutoffRows[0]?.["seq"];
            if (cutoff !== null && cutoff !== undefined) {
              const oldRows = await tx.run(
                `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", recipient: "$actor" })}
                 WHERE ${d.live("m")} AND m.seq <= $cutoff
                 RETURN m.ref_id AS ref_id`,
                { ns, actor: norm.actor, cutoff: Number(cutoff) },
              );
              for (const r of oldRows) {
                if (typeof r["ref_id"] === "string") {
                  await backend.nodes.deleteNode(r["ref_id"] as string, { tx });
                }
              }
            }
          }

          return { record: stored, created: isCreated };
        });
      });

      // Link typed graph edges (FOR, FROM, ABOUT) best-effort outside the core write tx.
      await linkMessageEdges(record.id, record.actor, norm);

      bell.push({ id: record.id, actor: record.actor, kind: record.kind });
      try {
        opts.onDeliver?.(record);
      } catch (err) {
        console.warn("[inbox] onDeliver hook failed:", (err as Error).message);
      }

      return { message: envelopeOf(record), created };
    },

    async list(actor, o = {}) {
      const res = await queryRecords(actor, o);
      return {
        messages: res.messages.map(envelopeOf),
        cursor: res.cursor,
        ...(res.more ? { more: true as const } : {}),
      };
    },

    async listRecords(actor, o = {}) {
      return queryRecords(actor, o);
    },

    async get(actor, id) {
      if (closed) throw new Error("inbox store is closed");
      const rows = await backend.query(
        `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", ref_id: "$id", recipient: "$actor" })}
         WHERE ${d.live("m")}
         RETURN ${projection} AS m LIMIT 1`,
        { ns, id, actor },
      );
      const m = rows[0]?.["m"] as Record<string, unknown> | undefined;
      return m ? graphRowToRecord(m) : null;
    },

    async update(actor, id, patch) {
      if (closed) throw new Error("inbox store is closed");
      const updated = await withWriteLock(async () => {
        if (closed) throw new Error("inbox store is closed");
        return backend.tx(async (tx) => {
          const rows = await tx.run(
            `MATCH ${d.node("m", "StrutMessage", { namespace: "$ns", ref_id: "$id", recipient: "$actor" })}
             WHERE ${d.live("m")}
             RETURN ${projection} AS m LIMIT 1`,
            { ns, id, actor },
          );
          const raw = rows[0]?.["m"] as Record<string, unknown> | undefined;
          if (!raw) return null;
          const current = graphRowToRecord(raw);

          if (seqCache === undefined) seqCache = await readMaxSeq(tx);
          const seq = ++seqCache;

          const set: Record<string, unknown> = { seq };
          const remove: string[] = [];

          if (patch.status !== undefined) {
            if (!(MESSAGE_STATUSES as readonly string[]).includes(patch.status)) {
              throw new Error(`update: invalid status "${patch.status}"`);
            }
            set["message_status"] = patch.status;
          }

          let nextMeta = current.meta ? { ...current.meta } : undefined;
          if (patch.meta !== undefined) {
            nextMeta = mergeMeta(nextMeta, patch.meta, patch.metaReplace);
          }

          if (patch.severity !== undefined) {
            if (!(INBOX_SEVERITIES as readonly string[]).includes(patch.severity)) {
              throw new Error(`update: invalid severity "${patch.severity}"`);
            }
            nextMeta = { ...(nextMeta ?? {}), severity: patch.severity };
            if (patch.urgency === undefined) set["urgency"] = severityToUrgency(patch.severity);
          }
          if (patch.urgency !== undefined) {
            if (!(MESSAGE_URGENCIES as readonly string[]).includes(patch.urgency)) {
              throw new Error(`update: invalid urgency "${patch.urgency}"`);
            }
            set["urgency"] = patch.urgency;
          }

          if (patch.meta !== undefined || patch.severity !== undefined) {
            if (nextMeta && Object.keys(nextMeta).length > 0) set["meta_json"] = JSON.stringify(nextMeta);
            else remove.push("meta_json");
          }

          if (patch.readAt !== undefined) {
            if (patch.readAt === null) remove.push("read_at");
            else set["read_at"] = isoToEpochSec(patch.readAt);
          }
          if (patch.resolvedAt !== undefined) {
            if (patch.resolvedAt === null) remove.push("resolved_at");
            else set["resolved_at"] = isoToEpochSec(patch.resolvedAt);
          }
          if (patch.snoozeUntil !== undefined) {
            if (patch.snoozeUntil === null) remove.push("snooze_until");
            else set["snooze_until"] = isoToEpochSec(patch.snoozeUntil);
          }
          if (patch.priorityScore !== undefined) {
            if (patch.priorityScore === null) remove.push("priority_score");
            else set["priority_score"] = patch.priorityScore;
          }
          if (patch.tags !== undefined) {
            if (patch.tags === null) remove.push("message_tags");
            else set["message_tags"] = patch.tags.map((t) => String(t).trim()).filter(Boolean);
          }
          if (patch.title !== undefined) {
            const t = cut(patch.title.trim(), INBOX_TITLE_MAX);
            if (!t) throw new Error("update: 'title' must be non-empty");
            set["title"] = t;
          }
          if (patch.summary !== undefined) {
            if (patch.summary === null || patch.summary.trim() === "") remove.push("body");
            else set["body"] = cut(patch.summary.trim(), INBOX_SUMMARY_MAX);
          }
          if (patch.pointer !== undefined) {
            if (patch.pointer === null) remove.push("refs_json");
            else set["refs_json"] = JSON.stringify(patch.pointer);
          }
          if (patch.replyKind !== undefined) {
            if (patch.replyKind === null) remove.push("reply_kind");
            else set["reply_kind"] = patch.replyKind;
          }
          if (patch.replyTarget !== undefined) {
            if (patch.replyTarget === null) remove.push("reply_target");
            else set["reply_target"] = patch.replyTarget;
          }
          if (patch.draftReply !== undefined) {
            if (patch.draftReply === null) remove.push("draft_reply");
            else set["draft_reply"] = patch.draftReply;
          }

          await backend.nodes.update(id, { set, ...(remove.length > 0 ? { remove } : {}) }, { tx });
          return readByRefId(tx, id);
        });
      });

      if (updated) {
        bell.push({ id: updated.id, actor: updated.actor, kind: updated.kind });
      }
      return updated;
    },

    async changes(actor, o = {}) {
      if (closed) throw new Error("inbox store is closed");
      const limit = Math.min(INBOX_READ_MAX, o.limit && o.limit > 0 ? Math.floor(o.limit) : INBOX_READ_MAX);
      const latest = await currentSeq();
      const dropped = await droppedSeq(actor);
      const { from, reset } = parseCursor(o.cursor, latest, dropped);
      const first = await collectChanges(actor, from, reset, limit, o.kind);
      const since = bell.cursor();
      const wait = Math.max(0, o.wait ?? 0);
      if (first.messages.length > 0 || reset || wait === 0 || o.signal?.aborted) return first;

      await bell.read({
        since,
        wait,
        filter: (r) => r.actor === actor && (!o.kind || r.kind === o.kind),
        ...(o.signal ? { signal: o.signal } : {}),
      });

      if (closed) return { cursor: String(seqCache ?? 0), messages: [] };
      return collectChanges(actor, from, false, limit, o.kind);
    },

    async close() {
      closed = true;
      bell.wakeAll();
    },
  };
}

// ── In-memory fallback (for graph-less `STRUT_WORKSPACE_BACKEND=fs` tests) ──

function createMemoryInbox(opts: InboxOptions = {}): Inbox {
  const keep = opts.keep ?? INBOX_KEEP;
  const bell = new LiveFeed<Ring>({
    max: Math.max(keep, INBOX_KEEP),
    keyOf: (r) => r.id,
    ...(opts.gatherMs !== undefined ? { gatherMs: opts.gatherMs } : {}),
  });
  let closed = false;
  let seqCounter = 0;
  const records = new Map<string, MessageRecord>();
  const byActorDedupe = new Map<string, string>();
  const droppedByActor = new Map<string, number>();

  const defaultOrigin = (): string | undefined => {
    const raw = typeof opts.origin === "function" ? opts.origin() : opts.origin;
    const trimmed = raw?.trim().replace(/\/+$/, "");
    return trimmed || undefined;
  };

  const dedupeMapKey = (actor: string, dedupeKey: string) => `${actor}\0${dedupeKey}`;

  const filterActor = (actor: string, o: InboxListOptions = {}): MessageRecord[] => {
    const out: MessageRecord[] = [];
    for (const r of records.values()) {
      if (r.actor !== actor) continue;
      if (o.kind && r.kind !== o.kind) continue;
      if (o.status && r.status !== o.status) continue;
      if (o.origin && r.origin !== o.origin.trim().replace(/\/+$/, "")) continue;
      if (o.unreadOnly && r.readAt !== undefined) continue;
      if (o.beforeSeq !== undefined && Number.isInteger(o.beforeSeq) && o.beforeSeq > 0 && r.seq >= o.beforeSeq) {
        continue;
      }
      out.push(r);
    }
    out.sort((a, b) => b.seq - a.seq);
    return out;
  };

  const collectChanges = (
    actor: string,
    from: number,
    reset: boolean,
    limit: number,
    kind?: string,
  ): InboxChangesRead => {
    const matched: MessageRecord[] = [];
    for (const r of records.values()) {
      if (r.actor !== actor) continue;
      if (r.seq <= from) continue;
      if (kind && r.kind !== kind) continue;
      matched.push(r);
    }
    matched.sort((a, b) => a.seq - b.seq);
    const more = matched.length > limit;
    const page = (more ? matched.slice(0, limit) : matched).map(envelopeOf);
    const cursor = more && page.length > 0 ? String(page[page.length - 1]!.seq) : String(seqCounter);
    return {
      cursor,
      ...(reset ? { reset: true as const } : {}),
      ...(more ? { more: true as const } : {}),
      messages: page,
    };
  };

  return {
    async deliver(input) {
      if (closed) throw new Error("inbox store is closed");
      const norm = normalizeDeliver(input, defaultOrigin);
      const now = new Date().toISOString();
      const seq = ++seqCounter;

      const existingId = norm.dedupeKey ? byActorDedupe.get(dedupeMapKey(norm.actor, norm.dedupeKey)) : undefined;
      const existing = existingId ? records.get(existingId) : undefined;

      let record: MessageRecord;
      let created: boolean;

      if (existing) {
        const mergedMeta = mergeMeta(existing.meta, norm.meta);
        record = {
          id: existing.id,
          actor: norm.actor,
          ...(norm.dedupeKey ? { dedupeKey: norm.dedupeKey } : {}),
          ...(norm.origin ? { origin: norm.origin } : {}),
          ...(norm.originId ? { originId: norm.originId } : {}),
          seq,
          kind: norm.kind,
          severity: norm.severity,
          urgency: norm.urgency,
          status: norm.status,
          title: norm.title,
          ...(norm.summary !== undefined ? { summary: norm.summary } : {}),
          ...(norm.pointer !== undefined ? { pointer: norm.pointer } : {}),
          ...(norm.senderActor
            ? { sender: norm.senderActor, senderActor: norm.senderActor }
            : norm.senderKind !== "system" && norm.senderId !== "system"
              ? { sender: norm.senderId }
              : {}),
          senderKind: norm.senderKind,
          senderId: norm.senderId,
          ...(norm.senderPackage ? { senderPackage: norm.senderPackage } : {}),
          ...(norm.priorityScore !== undefined ? { priorityScore: norm.priorityScore } : {}),
          ...(norm.tags && norm.tags.length > 0 ? { tags: norm.tags } : {}),
          ...(mergedMeta ? { meta: mergedMeta } : {}),
          ...(norm.deliverAt ? { deliverAt: norm.deliverAt } : {}),
          deliveredAt: now,
          ...(norm.snoozeUntil ? { snoozeUntil: norm.snoozeUntil } : {}),
          ...(existing.readAt ? { readAt: existing.readAt } : {}),
          ...(existing.resolvedAt ? { resolvedAt: existing.resolvedAt } : {}),
          ...(norm.replyKind ? { replyKind: norm.replyKind } : {}),
          ...(norm.replyTarget ? { replyTarget: norm.replyTarget } : {}),
          ...(norm.draftReply ? { draftReply: norm.draftReply } : {}),
          createdAt: existing.createdAt,
          updatedAt: now,
        };
        records.set(existing.id, record);
        created = false;
      } else {
        const id = newMessageId();
        record = {
          id,
          actor: norm.actor,
          ...(norm.dedupeKey ? { dedupeKey: norm.dedupeKey } : {}),
          ...(norm.origin ? { origin: norm.origin } : {}),
          ...(norm.originId ? { originId: norm.originId } : {}),
          seq,
          kind: norm.kind,
          severity: norm.severity,
          urgency: norm.urgency,
          status: norm.status,
          title: norm.title,
          ...(norm.summary !== undefined ? { summary: norm.summary } : {}),
          ...(norm.pointer !== undefined ? { pointer: norm.pointer } : {}),
          ...(norm.senderActor
            ? { sender: norm.senderActor, senderActor: norm.senderActor }
            : norm.senderKind !== "system" && norm.senderId !== "system"
              ? { sender: norm.senderId }
              : {}),
          senderKind: norm.senderKind,
          senderId: norm.senderId,
          ...(norm.senderPackage ? { senderPackage: norm.senderPackage } : {}),
          ...(norm.priorityScore !== undefined ? { priorityScore: norm.priorityScore } : {}),
          ...(norm.tags && norm.tags.length > 0 ? { tags: norm.tags } : {}),
          meta: norm.meta,
          ...(norm.deliverAt ? { deliverAt: norm.deliverAt } : {}),
          deliveredAt: now,
          ...(norm.snoozeUntil ? { snoozeUntil: norm.snoozeUntil } : {}),
          ...(norm.replyKind ? { replyKind: norm.replyKind } : {}),
          ...(norm.replyTarget ? { replyTarget: norm.replyTarget } : {}),
          ...(norm.draftReply ? { draftReply: norm.draftReply } : {}),
          createdAt: now,
          updatedAt: now,
        };
        records.set(id, record);
        if (norm.dedupeKey) byActorDedupe.set(dedupeMapKey(norm.actor, norm.dedupeKey), id);
        created = true;

        // Trim oldest beyond `keep`
        if (keep > 0) {
          const all = filterActor(norm.actor);
          if (all.length > keep) {
            const toDrop = all.slice(keep);
            let maxDropped = droppedByActor.get(norm.actor) ?? 0;
            for (const d of toDrop) {
              records.delete(d.id);
              if (d.dedupeKey) byActorDedupe.delete(dedupeMapKey(norm.actor, d.dedupeKey));
              if (d.seq > maxDropped) maxDropped = d.seq;
            }
            droppedByActor.set(norm.actor, maxDropped);
          }
        }
      }

      bell.push({ id: record.id, actor: record.actor, kind: record.kind });
      try {
        opts.onDeliver?.(record);
      } catch (err) {
        console.warn("[inbox] onDeliver hook failed:", (err as Error).message);
      }
      return { message: envelopeOf(record), created };
    },

    async list(actor, o = {}) {
      const limit = Math.min(INBOX_READ_MAX, o.limit && o.limit > 0 ? Math.floor(o.limit) : INBOX_DEFAULT_LIMIT);
      const all = filterActor(actor, o);
      const more = all.length > limit;
      return {
        messages: (more ? all.slice(0, limit) : all).map(envelopeOf),
        cursor: String(seqCounter),
        ...(more ? { more: true as const } : {}),
      };
    },

    async listRecords(actor, o = {}) {
      const limit = Math.min(INBOX_READ_MAX, o.limit && o.limit > 0 ? Math.floor(o.limit) : INBOX_DEFAULT_LIMIT);
      const all = filterActor(actor, o);
      const more = all.length > limit;
      return {
        messages: more ? all.slice(0, limit) : all,
        cursor: String(seqCounter),
        ...(more ? { more: true as const } : {}),
      };
    },

    async get(actor, id) {
      if (closed) throw new Error("inbox store is closed");
      const r = records.get(id);
      return r && r.actor === actor ? { ...r } : null;
    },

    async update(actor, id, patch) {
      if (closed) throw new Error("inbox store is closed");
      const current = records.get(id);
      if (!current || current.actor !== actor) return null;

      const next: MessageRecord = { ...current, seq: ++seqCounter, updatedAt: new Date().toISOString() };
      if (patch.status !== undefined) {
        if (!(MESSAGE_STATUSES as readonly string[]).includes(patch.status)) {
          throw new Error(`update: invalid status "${patch.status}"`);
        }
        next.status = patch.status;
      }
      let nextMeta = current.meta ? { ...current.meta } : undefined;
      if (patch.meta !== undefined) nextMeta = mergeMeta(nextMeta, patch.meta, patch.metaReplace);
      if (patch.severity !== undefined) {
        if (!(INBOX_SEVERITIES as readonly string[]).includes(patch.severity)) {
          throw new Error(`update: invalid severity "${patch.severity}"`);
        }
        next.severity = patch.severity;
        nextMeta = { ...(nextMeta ?? {}), severity: patch.severity };
        if (patch.urgency === undefined) next.urgency = severityToUrgency(patch.severity);
      }
      if (patch.urgency !== undefined) {
        if (!(MESSAGE_URGENCIES as readonly string[]).includes(patch.urgency)) {
          throw new Error(`update: invalid urgency "${patch.urgency}"`);
        }
        next.urgency = patch.urgency;
        if (patch.severity === undefined) next.severity = urgencyToSeverity(patch.urgency, nextMeta?.["severity"]);
      }
      if (nextMeta && Object.keys(nextMeta).length > 0) next.meta = nextMeta;
      else delete next.meta;

      if (patch.readAt !== undefined) {
        if (patch.readAt === null) delete next.readAt;
        else next.readAt = new Date(isoToEpochSec(patch.readAt) * 1000).toISOString();
      }
      if (patch.resolvedAt !== undefined) {
        if (patch.resolvedAt === null) delete next.resolvedAt;
        else next.resolvedAt = new Date(isoToEpochSec(patch.resolvedAt) * 1000).toISOString();
      }
      if (patch.snoozeUntil !== undefined) {
        if (patch.snoozeUntil === null) delete next.snoozeUntil;
        else next.snoozeUntil = new Date(isoToEpochSec(patch.snoozeUntil) * 1000).toISOString();
      }
      if (patch.priorityScore !== undefined) {
        if (patch.priorityScore === null) delete next.priorityScore;
        else next.priorityScore = patch.priorityScore;
      }
      if (patch.tags !== undefined) {
        if (patch.tags === null) delete next.tags;
        else next.tags = patch.tags.map((t) => String(t).trim()).filter(Boolean);
      }
      if (patch.title !== undefined) {
        const t = cut(patch.title.trim(), INBOX_TITLE_MAX);
        if (!t) throw new Error("update: 'title' must be non-empty");
        next.title = t;
      }
      if (patch.summary !== undefined) {
        if (patch.summary === null || patch.summary.trim() === "") delete next.summary;
        else next.summary = cut(patch.summary.trim(), INBOX_SUMMARY_MAX);
      }
      if (patch.pointer !== undefined) {
        if (patch.pointer === null) delete next.pointer;
        else next.pointer = patch.pointer;
      }
      if (patch.replyKind !== undefined) {
        if (patch.replyKind === null) delete next.replyKind;
        else next.replyKind = patch.replyKind;
      }
      if (patch.replyTarget !== undefined) {
        if (patch.replyTarget === null) delete next.replyTarget;
        else next.replyTarget = patch.replyTarget;
      }
      if (patch.draftReply !== undefined) {
        if (patch.draftReply === null) delete next.draftReply;
        else next.draftReply = patch.draftReply;
      }

      records.set(id, next);
      bell.push({ id: next.id, actor: next.actor, kind: next.kind });
      return { ...next };
    },

    async changes(actor, o = {}) {
      if (closed) throw new Error("inbox store is closed");
      const limit = Math.min(INBOX_READ_MAX, o.limit && o.limit > 0 ? Math.floor(o.limit) : INBOX_READ_MAX);
      const dropped = droppedByActor.get(actor) ?? 0;
      const { from, reset } = parseCursor(o.cursor, seqCounter, dropped);
      const first = collectChanges(actor, from, reset, limit, o.kind);
      const since = bell.cursor();
      const wait = Math.max(0, o.wait ?? 0);
      if (first.messages.length > 0 || reset || wait === 0 || o.signal?.aborted) return first;

      await bell.read({
        since,
        wait,
        filter: (r) => r.actor === actor && (!o.kind || r.kind === o.kind),
        ...(o.signal ? { signal: o.signal } : {}),
      });

      if (closed) return { cursor: String(seqCounter), messages: [] };
      return collectChanges(actor, from, false, limit, o.kind);
    },

    async close() {
      closed = true;
      bell.wakeAll();
    },
  };
}

function isGraphBackend(source: InboxSource): source is GraphBackend {
  return Boolean(source && typeof source === "object" && "nodes" in source && "edges" in source && "dialect" in source);
}

/**
 * Create a durable per-actor inbox store backed by `StrutMessage` nodes when
 * given a `GraphBackend`, or an in-memory store when `source` is omitted or
 * `INBOX_IN_MEMORY`.
 */
export function createInbox(source?: InboxSource, opts: InboxOptions = {}): Inbox {
  return isGraphBackend(source) ? createGraphInbox(source, opts) : createMemoryInbox(opts);
}
