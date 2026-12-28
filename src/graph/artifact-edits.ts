/**
 * Sequenced live-edit requests on job deliverables in the knowledge graph.
 *
 * Each submitted edit comment is stored as a `StrutArtifactEdit` node with a
 * 1-based monotonic `seq` per `(job_id, artifact_id)`, linked as:
 *
 *   StrutArtifact ──HAS_EDIT──▶ StrutArtifactEdit
 *   StrutArtifactEdit ──NEXT_EDIT──▶ StrutArtifactEdit   (chronological chain)
 *   Person ──AUTHORED──▶ StrutArtifactEdit
 *   StrutArtifactEdit ──APPLIED_BY──▶ StrutRun
 *
 * Works identically on Neo4j and LadybugDB: uses `edit_status` (not `status`,
 * which the reader hides when `"failed"`) and `requested_at` (not `created_at`,
 * which is a reserved core column on LadybugDB).
 */
import { randomUUID } from "node:crypto";
import type { People, PeopleReader } from "../people.js";
import type { GraphBackend } from "./backend.js";
import { composeNodeKey } from "./node-writer.js";
import { personNode } from "./projector.js";
import { getStrutSchema } from "./strut-schemas.js";

export const ARTIFACT_EDIT_TYPE = "StrutArtifactEdit";

export const ARTIFACT_EDIT_STATUSES = ["pending", "in_progress", "applied", "failed"] as const;
export type ArtifactEditStatus = (typeof ARTIFACT_EDIT_STATUSES)[number];

export const ARTIFACT_EDIT_TARGET_KINDS = ["text", "element"] as const;
export type ArtifactEditTargetKind = (typeof ARTIFACT_EDIT_TARGET_KINDS)[number];

export interface ArtifactEditRecord {
  editId: string;
  refId: string;
  jobId: string;
  artifactId: string;
  path: string;
  seq: number;
  targetKind: ArtifactEditTargetKind;
  targetQuote?: string;
  targetSelector?: string;
  comment: string;
  authorActor: string;
  authorName: string;
  status: ArtifactEditStatus;
  createdAt: string;
  appliedAt?: string;
  conversationId?: string;
  runId?: string;
  summary?: string;
}

export interface CreateArtifactEditInput {
  jobId: string;
  path: string;
  /** Stable artifact id within the job. Defaults to `path`. */
  artifactId?: string;
  /** Display title used if upserting a missing `StrutArtifact` node. */
  title?: string;
  /** Optional artifact kind used if upserting a missing `StrutArtifact` node. */
  kind?: string;
  /** Optional URL used if upserting a missing `StrutArtifact` node. */
  url?: string;
  targetKind: ArtifactEditTargetKind;
  targetQuote?: string;
  targetSelector?: string;
  comment: string;
  authorActor: string;
  /** Display name; resolved from `people` when omitted, falling back to `authorActor`. */
  authorName?: string;
  conversationId?: string;
  /** Override request timestamp (ISO string or epoch seconds); defaults to now. */
  requestedAt?: string | number;
}

export interface ListArtifactEditsQuery {
  jobId: string;
  path?: string;
  artifactId?: string;
  status?: ArtifactEditStatus;
}

export interface UpdateArtifactEditPatch {
  status: ArtifactEditStatus;
  appliedAt?: string | number;
  runId?: string;
  summary?: string;
}

export interface ArtifactEditOptions {
  people?: PeopleReader & Partial<Pick<People, "nameOf">>;
}

const EDIT_FIELDS = [
  "ref_id",
  "edit_id",
  "job_id",
  "artifact_id",
  "path",
  "seq",
  "target_kind",
  "target_quote",
  "target_selector",
  "comment",
  "author_actor",
  "author_name",
  "edit_status",
  "requested_at",
  "applied_at",
  "conversation_id",
  "run_id",
  "summary",
] as const;

/** Per-(backend, jobId, artifactId) mutex so concurrent appends get contiguous
 *  `seq` numbers and a single linear `NEXT_EDIT` chain. */
const appendQueues = new WeakMap<GraphBackend, Map<string, Promise<unknown>>>();

function serializeAppend<T>(backend: GraphBackend, key: string, fn: () => Promise<T>): Promise<T> {
  let byKey = appendQueues.get(backend);
  if (!byKey) appendQueues.set(backend, (byKey = new Map()));
  const prev = byKey.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tracked = next.finally(() => {
    if (byKey!.get(key) === tracked) byKey!.delete(key);
  });
  byKey.set(key, tracked);
  return next;
}

function isStatus(v: unknown): v is ArtifactEditStatus {
  return typeof v === "string" && (ARTIFACT_EDIT_STATUSES as readonly string[]).includes(v);
}

function isTargetKind(v: unknown): v is ArtifactEditTargetKind {
  return typeof v === "string" && (ARTIFACT_EDIT_TARGET_KINDS as readonly string[]).includes(v);
}

function toIso(v: unknown): string | undefined {
  if (typeof v === "number" && Number.isFinite(v)) {
    // Graph datetime properties are stored as epoch seconds.
    const ms = v > 1e12 ? v : v * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof v === "string" && v.trim()) {
    const num = Number(v);
    if (Number.isFinite(num) && /^\d+(\.\d+)?$/.test(v.trim())) {
      const ms = num > 1e12 ? num : num * 1000;
      return new Date(ms).toISOString();
    }
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : v;
  }
  return undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function rowToRecord(refId: string, props: Record<string, unknown>): ArtifactEditRecord {
  const createdAt = toIso(props["requested_at"]) ?? new Date(0).toISOString();
  const appliedAt = toIso(props["applied_at"]);
  const targetQuote = str(props["target_quote"]);
  const targetSelector = str(props["target_selector"]);
  const conversationId = str(props["conversation_id"]);
  const runId = str(props["run_id"]);
  const summary = str(props["summary"]);
  const rawStatus = props["edit_status"];
  const rawKind = props["target_kind"];
  return {
    editId: String(props["edit_id"] ?? ""),
    refId,
    jobId: String(props["job_id"] ?? ""),
    artifactId: String(props["artifact_id"] ?? ""),
    path: String(props["path"] ?? ""),
    seq: Number(props["seq"] ?? 0),
    targetKind: isTargetKind(rawKind) ? rawKind : "text",
    ...(targetQuote !== undefined ? { targetQuote } : {}),
    ...(targetSelector !== undefined ? { targetSelector } : {}),
    comment: String(props["comment"] ?? ""),
    authorActor: String(props["author_actor"] ?? ""),
    authorName: String(props["author_name"] ?? ""),
    status: isStatus(rawStatus) ? rawStatus : "pending",
    createdAt,
    ...(appliedAt !== undefined ? { appliedAt } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(summary !== undefined ? { summary } : {}),
  };
}

function editKey(editId: string): string {
  return composeNodeKey(getStrutSchema(ARTIFACT_EDIT_TYPE)!, { edit_id: editId });
}

/** Ensure the `StrutArtifact` node exists for `(jobId, artifactId)`, upserting
 *  it (and linking `StrutJob -[:HAS_ARTIFACT]-> StrutArtifact` if the job node
 *  already exists) when not yet projected. */
async function ensureArtifactNode(
  backend: GraphBackend,
  input: Pick<CreateArtifactEditInput, "jobId" | "path" | "title" | "kind" | "url"> & { artifactId: string },
): Promise<string> {
  const artifactSchema = getStrutSchema("StrutArtifact")!;
  const key = composeNodeKey(artifactSchema, { job_id: input.jobId, artifact_id: input.artifactId });
  const existing = await backend.reader.getNodeByKey("StrutArtifact", key).catch(() => null);
  if (existing) return existing.ref_id;

  const url = input.url ?? `/jobs/${encodeURIComponent(input.jobId)}/files/${input.path}`;
  const written = await backend.nodes.write(
    {
      type: "StrutArtifact",
      data: {
        job_id: input.jobId,
        artifact_id: input.artifactId,
        title: input.title?.trim() || input.artifactId,
        path: input.path,
        url,
        ...(input.kind ? { kind: input.kind } : {}),
      },
    },
    "upsert",
  );

  // Link to the StrutJob node if it already exists in the graph.
  const jobSchema = getStrutSchema("StrutJob")!;
  const jobNode = await backend.reader
    .getNodeByKey("StrutJob", composeNodeKey(jobSchema, { job_id: input.jobId }))
    .catch(() => null);
  if (jobNode) {
    await backend.edges.write({
      edge: "HAS_ARTIFACT",
      source_ref_id: jobNode.ref_id,
      target_ref_id: written.ref_id,
    });
  }
  return written.ref_id;
}

async function resolveAuthorName(actor: string, explicit?: string, opts?: ArtifactEditOptions): Promise<string> {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed;
  if (opts?.people?.nameOf) {
    const name = await opts.people.nameOf(actor).catch(() => undefined);
    if (name) return name;
  } else if (opts?.people) {
    const names = await opts.people.names([actor]).catch(() => undefined);
    if (names?.[actor]?.name) return names[actor]!.name!;
  }
  return actor;
}

/**
 * Append a new sequenced `StrutArtifactEdit` node (`seq = max + 1`), link
 * `StrutArtifact -[:HAS_EDIT]-> StrutArtifactEdit`, `prev -[:NEXT_EDIT]-> edit`,
 * and `Person -[:AUTHORED]-> edit`.
 */
export function createArtifactEdit(
  backend: GraphBackend,
  input: CreateArtifactEditInput,
  opts?: ArtifactEditOptions,
): Promise<ArtifactEditRecord> {
  const artifactId = input.artifactId?.trim() || input.path;
  const queueKey = `${input.jobId}\u0000${artifactId}`;
  return serializeAppend(backend, queueKey, async () => {
    const authorName = await resolveAuthorName(input.authorActor, input.authorName, opts);
    const [artifactRef, authorRef] = await Promise.all([
      ensureArtifactNode(backend, { ...input, artifactId }),
      personNode(backend, input.authorActor, opts?.people),
    ]);

    const { namespace: ns, dialect: d } = backend;
    const prevRows = await backend.query(
      `MATCH ${d.node("e", ARTIFACT_EDIT_TYPE, { namespace: "$ns", job_id: "$job", artifact_id: "$artifact" })}
       WHERE ${d.live("e")}
       RETURN e.ref_id AS ref_id, e.seq AS seq
       ORDER BY e.seq DESC
       LIMIT 1`,
      { ns, job: input.jobId, artifact: artifactId },
    );
    const prevRow = prevRows[0];
    const prevRef = typeof prevRow?.["ref_id"] === "string" ? prevRow["ref_id"] : undefined;
    const prevSeq = prevRow?.["seq"] !== undefined && prevRow?.["seq"] !== null ? Number(prevRow["seq"]) : 0;
    const seq = Number.isFinite(prevSeq) ? prevSeq + 1 : 1;

    const editId = randomUUID();
    const requestedAt = input.requestedAt ?? new Date().toISOString();
    const data: Record<string, unknown> = {
      edit_id: editId,
      job_id: input.jobId,
      artifact_id: artifactId,
      path: input.path,
      seq,
      target_kind: input.targetKind,
      ...(input.targetQuote !== undefined && input.targetQuote !== "" ? { target_quote: input.targetQuote } : {}),
      ...(input.targetSelector !== undefined && input.targetSelector !== "" ? { target_selector: input.targetSelector } : {}),
      comment: input.comment,
      author_actor: input.authorActor,
      author_name: authorName,
      edit_status: "pending",
      requested_at: requestedAt,
      ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
    };

    const written = await backend.nodes.write({ type: ARTIFACT_EDIT_TYPE, data }, "create");

    const edgesToWrite: Array<{ edge: string; source_ref_id: string; target_ref_id: string }> = [
      { edge: "HAS_EDIT", source_ref_id: artifactRef, target_ref_id: written.ref_id },
    ];
    if (prevRef) {
      edgesToWrite.push({ edge: "NEXT_EDIT", source_ref_id: prevRef, target_ref_id: written.ref_id });
    }
    if (authorRef) {
      edgesToWrite.push({ edge: "AUTHORED", source_ref_id: authorRef, target_ref_id: written.ref_id });
    }
    await backend.edges.writeMany(edgesToWrite);

    return rowToRecord(written.ref_id, {
      ...data,
      requested_at: toIso(requestedAt) ?? new Date().toISOString(),
    });
  });
}

/**
 * List `StrutArtifactEdit` records for a job (optionally filtered by `path`,
 * `artifactId`, and/or `status`), sorted chronologically by `seq` ascending.
 */
export async function listArtifactEdits(
  backend: GraphBackend,
  query: ListArtifactEditsQuery,
): Promise<ArtifactEditRecord[]> {
  const { namespace: ns, dialect: d } = backend;
  const matchProps: Record<string, string> = { namespace: "$ns", job_id: "$job" };
  const params: Record<string, unknown> = { ns, job: query.jobId };
  if (query.path) {
    matchProps["path"] = "$path";
    params["path"] = query.path;
  }
  if (query.artifactId) {
    matchProps["artifact_id"] = "$artifact";
    params["artifact"] = query.artifactId;
  }
  if (query.status) {
    matchProps["edit_status"] = "$status";
    params["status"] = query.status;
  }
  const rows = await backend.query(
    `MATCH ${d.node("e", ARTIFACT_EDIT_TYPE, matchProps)}
     WHERE ${d.live("e")}
     RETURN ${d.project("e", EDIT_FIELDS)} AS p
     ORDER BY e.seq ASC, e.requested_at ASC`,
    params,
  );
  return rows
    .map((r) => {
      const p = (r["p"] ?? {}) as Record<string, unknown>;
      return rowToRecord(String(p["ref_id"] ?? ""), p);
    })
    .sort((a, b) => a.seq - b.seq || a.createdAt.localeCompare(b.createdAt));
}

/** Read a single `StrutArtifactEdit` by its `editId`, or null when missing. */
export async function getArtifactEdit(backend: GraphBackend, editId: string): Promise<ArtifactEditRecord | null> {
  const node = await backend.reader.getNodeByKey(ARTIFACT_EDIT_TYPE, editKey(editId)).catch(() => null);
  if (!node) return null;
  return rowToRecord(node.ref_id, node.properties);
}

/**
 * Transition an edit's status (`in_progress` / `applied` / `failed`),
 * recording `applied_at`, `run_id`, `summary`, and linking
 * `StrutArtifactEdit -[:APPLIED_BY]-> StrutRun` when the run exists in the graph.
 */
export async function updateArtifactEditStatus(
  backend: GraphBackend,
  editId: string,
  patch: UpdateArtifactEditPatch,
): Promise<ArtifactEditRecord | null> {
  const existing = await backend.reader.getNodeByKey(ARTIFACT_EDIT_TYPE, editKey(editId)).catch(() => null);
  if (!existing) return null;

  const set: Record<string, unknown> = { edit_status: patch.status };
  if (patch.appliedAt !== undefined) {
    set["applied_at"] = patch.appliedAt;
  } else if (patch.status === "applied") {
    set["applied_at"] = new Date().toISOString();
  }
  if (patch.runId !== undefined) set["run_id"] = patch.runId;
  if (patch.summary !== undefined) set["summary"] = patch.summary;

  await backend.nodes.update(existing.ref_id, { set });

  if (patch.runId) {
    const runSchema = getStrutSchema("StrutRun")!;
    const runNode = await backend.reader
      .getNodeByKey("StrutRun", composeNodeKey(runSchema, { run_id: patch.runId }))
      .catch(() => null);
    if (runNode) {
      await backend.edges.write({
        edge: "APPLIED_BY",
        source_ref_id: existing.ref_id,
        target_ref_id: runNode.ref_id,
      });
    }
  }

  const updated = await backend.reader.getNodeByKey(ARTIFACT_EDIT_TYPE, editKey(editId)).catch(() => null);
  return updated ? rowToRecord(updated.ref_id, updated.properties) : rowToRecord(existing.ref_id, { ...existing.properties, ...set });
}
