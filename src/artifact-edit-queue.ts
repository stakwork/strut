/**
 * Graph-backed sequential dispatch queue for live artifact edits.
 *
 * The knowledge graph (`StrutArtifactEdit` nodes ordered by `seq`) is the
 * single source of truth for pending edits — no queue state is stuffed into
 * free text. For each `(jobId, artifactId)` pair, at most one edit is
 * `in_progress` at a time:
 *
 *   pending ──▶ in_progress ──▶ applied (with applied_at, run_id, APPLIED_BY -> StrutRun)
 *                           └──▶ failed  (with run_id, summary)
 *
 * Dispatch routing:
 * - When the edit carries a `conversationId` and the `orchestrator` workflow
 *   is available, dispatches a turn on `orchestrator` continuing that
 *   conversation (`session: conversationId`, `wake: true`), passing the
 *   `editId`, graph `refId`, and artifact reference. When `orchestrator`
 *   continues the artifact's job (`job/continue`), completion tracks that
 *   child job run so the edit only transitions to `applied` once the file
 *   update actually finishes.
 * - When opened standalone (no `conversationId`, or `orchestrator` is not
 *   available), dispatches directly to the artifact's job.
 *
 * When a run settles, the queue advances immediately to the next `pending`
 * `StrutArtifactEdit` in `seq` order from the graph.
 */
import type { Flow } from "./core.js";
import type { GraphBackend } from "./graph/backend.js";
import {
  getArtifactEdit,
  listArtifactEdits,
  updateArtifactEditStatus,
  type ArtifactEditRecord,
} from "./graph/artifact-edits.js";

export interface ArtifactEditActor {
  actor?: string;
  principal?: string;
}

export interface ArtifactEditQueueDeps {
  graph: GraphBackend;
  isJobBusy: (jobId: string) => boolean;
  isSessionBusy: (sessionId: string) => boolean;
  getOrchestratorFlow: () => Promise<Flow | null>;
  /** Resolve the job workflow to launch for standalone edits (null when none is published). */
  getJobWorkflow: (jobId: string) => Promise<string | null>;
  launchOrchestrator: (
    flow: Flow,
    opts: { prompt: string; session: string; actor?: string; principal?: string },
  ) => Promise<string>;
  launchJob: (opts: {
    job: string;
    workflow: string;
    prompt: string;
    actor?: string;
    principal?: string;
  }) => Promise<string>;
  /** Ensure the finished run's `StrutRun` node is projected before linking `APPLIED_BY`. */
  projectRun?: (workflow: string, runId: string) => Promise<void>;
  /** Delay before retrying when a job or conversation session is busy (default 500ms). */
  retryMs?: number;
}

export interface SettledRunInfo {
  workflow: string;
  runId: string;
  job?: string;
  session?: string;
  status: string;
  text?: string;
  error?: string;
}

export interface EnqueueArtifactEditResult {
  runId?: string;
  queued: boolean;
}

interface ActiveEditDispatch {
  key: string;
  jobId: string;
  artifactId: string;
  editId: string;
  seq: number;
  conversationId?: string;
  orchRunId?: string;
  orchWorkflow?: string;
  jobRunId?: string;
  jobWorkflow?: string;
  /** Set if the child job run already settled before the orchestrator turn finished. */
  jobSettled?: SettledRunInfo;
}

interface WaitingTarget {
  jobId: string;
  artifactId: string;
  conversationId?: string;
}

const DEFAULT_RETRY_MS = 500;
const SUMMARY_MAX = 400;

function artifactKey(jobId: string, artifactId: string): string {
  return `${jobId}\u0000${artifactId}`;
}

function summarizeReply(text?: string): string | undefined {
  if (!text) return undefined;
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  return clean.length > SUMMARY_MAX ? `${clean.slice(0, SUMMARY_MAX - 1)}…` : clean;
}

function isPdfPath(path: string): boolean {
  return /\.pdf$/i.test(path);
}

/** Structured prompt for `orchestrator` when an edit is submitted beside an
 *  open Jamie conversation. Passes the edit's graph identity and artifact
 *  reference rather than stuffing queue state into free text. */
export function buildOrchestratorEditPrompt(edit: Pick<ArtifactEditRecord, "editId" | "refId" | "seq" | "jobId" | "artifactId" | "path">): string {
  const pdfNote = isPdfPath(edit.path)
    ? " For this PDF artifact, have the job update the underlying source (HTML/Markdown/script) and regenerate the PDF in place when present, or edit/regenerate the PDF directly."
    : "";
  return (
    `Apply live artifact edit #${edit.seq} (editId: ${edit.editId}, graph ref_id: ${edit.refId}) ` +
    `on job "${edit.jobId}", artifact "${edit.path}" (artifactId: "${edit.artifactId}"). ` +
    `Read the StrutArtifactEdit node from the graph (graph/graph-get with ref_id "${edit.refId}") ` +
    `for the exact target and requested change, then continue job "${edit.jobId}" with job/continue ` +
    `so it updates "${edit.path}" in place.${pdfNote}`
  );
}

/** Structured prompt for direct `job` dispatch when an artifact is edited
 *  standalone (no active conversation). */
export function buildJobEditPrompt(edit: Pick<ArtifactEditRecord, "editId" | "refId" | "seq" | "jobId" | "artifactId" | "path">): string {
  const pdfNote = isPdfPath(edit.path)
    ? " Since this is a PDF artifact, update the underlying source file (HTML/Markdown/script) and regenerate the PDF in place when present, or edit/regenerate the PDF directly."
    : "";
  return (
    `Apply live artifact edit #${edit.seq} (editId: ${edit.editId}, graph ref_id: ${edit.refId}) ` +
    `to artifact "${edit.path}" (artifactId: "${edit.artifactId}") in this job. ` +
    `Read the StrutArtifactEdit node from the graph (graph/graph-get with ref_id "${edit.refId}") ` +
    `for the exact target quote/selector and requested change, then update "${edit.path}" in place ` +
    `and include it in your reply's artifacts.${pdfNote}`
  );
}

export interface ArtifactEditQueue {
  /** Enqueue a newly created `StrutArtifactEdit` and dispatch immediately if idle. */
  enqueue(edit: ArtifactEditRecord, who?: ArtifactEditActor): Promise<EnqueueArtifactEditResult>;
  /** Associate a child job run launched by an orchestrator edit turn with that edit. */
  noteJobRunStarted(jobId: string, runId: string, workflow: string, startedByRunId?: string): void;
  /** Notify the queue that a detached run has finished and been untracked. */
  onRunSettled(info: SettledRunInfo): Promise<void>;
  /** Cancel any retry timers (called on server shutdown). */
  close(): void;
}

export function createArtifactEditQueue(deps: ArtifactEditQueueDeps): ArtifactEditQueue {
  const retryMs = deps.retryMs ?? DEFAULT_RETRY_MS;
  const activeByKey = new Map<string, ActiveEditDispatch>();
  const waitingByKey = new Map<string, WaitingTarget>();
  const actorByEditId = new Map<string, ArtifactEditActor>();
  const draining = new Map<string, Promise<string | undefined>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let closed = false;

  function clearRetry(key: string): void {
    const t = timers.get(key);
    if (t) {
      clearTimeout(t);
      timers.delete(key);
    }
  }

  function scheduleRetry(target: WaitingTarget): void {
    if (closed) return;
    const key = artifactKey(target.jobId, target.artifactId);
    waitingByKey.set(key, target);
    if (timers.has(key)) return;
    const t = setTimeout(() => {
      timers.delete(key);
      if (!closed) void drain(target.jobId, target.artifactId);
    }, retryMs);
    t.unref?.();
    timers.set(key, t);
  }

  async function finalizeEdit(
    active: ActiveEditDispatch,
    runInfo: SettledRunInfo,
  ): Promise<void> {
    activeByKey.delete(active.key);
    actorByEditId.delete(active.editId);
    if (deps.projectRun) {
      await deps.projectRun(runInfo.workflow, runInfo.runId).catch(() => undefined);
    }
    const current = await getArtifactEdit(deps.graph, active.editId).catch(() => null);
    if (current && current.status === "in_progress") {
      if (runInfo.status === "success") {
        await updateArtifactEditStatus(deps.graph, active.editId, {
          status: "applied",
          runId: runInfo.runId,
          ...(summarizeReply(runInfo.text) ? { summary: summarizeReply(runInfo.text) } : {}),
        }).catch((err) => console.error(`[artifact-edits] failed to mark ${active.editId} applied:`, err));
      } else {
        await updateArtifactEditStatus(deps.graph, active.editId, {
          status: "failed",
          runId: runInfo.runId,
          summary: runInfo.error ?? `Run ${runInfo.status}`,
        }).catch((err) => console.error(`[artifact-edits] failed to mark ${active.editId} failed:`, err));
      }
    }
    if (!closed) {
      await drain(active.jobId, active.artifactId);
    }
  }

  /** Serialized per-artifact drain: reads the next pending edit in `seq` order
   *  from the graph, marks it `in_progress`, and dispatches it when idle. */
  function drain(jobId: string, artifactId: string, expectEditId?: string): Promise<string | undefined> {
    const key = artifactKey(jobId, artifactId);
    const prev = draining.get(key) ?? Promise.resolve(undefined);
    const next = prev.catch(() => undefined).then(() => drainOnce(jobId, artifactId, expectEditId));
    const tracked = next.finally(() => {
      if (draining.get(key) === tracked) draining.delete(key);
    });
    draining.set(key, tracked);
    return next;
  }

  async function drainOnce(jobId: string, artifactId: string, expectEditId?: string): Promise<string | undefined> {
    if (closed) return undefined;
    const key = artifactKey(jobId, artifactId);
    if (activeByKey.has(key)) {
      waitingByKey.set(key, { jobId, artifactId });
      return undefined;
    }

    const edits = await listArtifactEdits(deps.graph, { jobId, artifactId }).catch(() => []);
    // Respect any edit already marked in_progress in the graph.
    if (edits.some((e) => e.status === "in_progress")) {
      return undefined;
    }
    const nextEdit = edits.find((e) => e.status === "pending");
    if (!nextEdit) {
      waitingByKey.delete(key);
      clearRetry(key);
      return undefined;
    }

    const orchFlow = nextEdit.conversationId ? await deps.getOrchestratorFlow().catch(() => null) : null;
    const useOrchestrator = Boolean(nextEdit.conversationId && orchFlow);
    const jobWorkflow = useOrchestrator ? null : await deps.getJobWorkflow(jobId).catch(() => null);
    if (!useOrchestrator && !jobWorkflow) {
      // No dispatchable workflow is published in this workspace (e.g. headless
      // persistence-only server); leave the edit pending in the graph.
      waitingByKey.delete(key);
      clearRetry(key);
      return undefined;
    }

    if (useOrchestrator) {
      if (deps.isSessionBusy(nextEdit.conversationId!) || deps.isJobBusy(jobId)) {
        scheduleRetry({ jobId, artifactId, conversationId: nextEdit.conversationId });
        return undefined;
      }
    } else if (deps.isJobBusy(jobId)) {
      scheduleRetry({ jobId, artifactId });
      return undefined;
    }

    clearRetry(key);
    waitingByKey.delete(key);

    await updateArtifactEditStatus(deps.graph, nextEdit.editId, { status: "in_progress" });
    const who = actorByEditId.get(nextEdit.editId) ?? { actor: nextEdit.authorActor };

    const active: ActiveEditDispatch = {
      key,
      jobId,
      artifactId,
      editId: nextEdit.editId,
      seq: nextEdit.seq,
      ...(nextEdit.conversationId ? { conversationId: nextEdit.conversationId } : {}),
    };
    // Register active BEFORE launching so synchronous/fast run launches can
    // bind child job runs or settle cleanly.
    activeByKey.set(key, active);

    try {
      if (useOrchestrator && orchFlow && nextEdit.conversationId) {
        const runId = await deps.launchOrchestrator(orchFlow, {
          prompt: buildOrchestratorEditPrompt(nextEdit),
          session: nextEdit.conversationId,
          ...(who.actor ? { actor: who.actor } : {}),
          ...(who.principal ? { principal: who.principal } : {}),
        });
        active.orchRunId = runId;
        active.orchWorkflow = orchFlow.name;
        return expectEditId === undefined || expectEditId === nextEdit.editId ? runId : undefined;
      } else {
        const runId = await deps.launchJob({
          job: jobId,
          workflow: jobWorkflow!,
          prompt: buildJobEditPrompt(nextEdit),
          ...(who.actor ? { actor: who.actor } : {}),
          ...(who.principal ? { principal: who.principal } : {}),
        });
        active.jobRunId = runId;
        active.jobWorkflow = jobWorkflow!;
        return expectEditId === undefined || expectEditId === nextEdit.editId ? runId : undefined;
      }
    } catch (err) {
      activeByKey.delete(key);
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("job_busy:") || msg.includes("busy")) {
        // Race with another launch: return to pending and retry shortly.
        await updateArtifactEditStatus(deps.graph, nextEdit.editId, { status: "pending" }).catch(() => undefined);
        scheduleRetry({
          jobId,
          artifactId,
          ...(nextEdit.conversationId ? { conversationId: nextEdit.conversationId } : {}),
        });
        return undefined;
      }
      await updateArtifactEditStatus(deps.graph, nextEdit.editId, {
        status: "failed",
        summary: msg,
      }).catch(() => undefined);
      actorByEditId.delete(nextEdit.editId);
      // Continue with any subsequent pending edits.
      if (!closed) void drain(jobId, artifactId);
      return undefined;
    }
  }

  return {
    async enqueue(edit, who) {
      if (who) actorByEditId.set(edit.editId, who);
      const runId = await drain(edit.jobId, edit.artifactId, edit.editId);
      return runId ? { runId, queued: false } : { queued: true };
    },

    noteJobRunStarted(jobId, runId, workflow, startedByRunId) {
      for (const active of activeByKey.values()) {
        if (active.jobId !== jobId || active.jobRunId) continue;
        if (startedByRunId && active.orchRunId && startedByRunId === active.orchRunId) {
          active.jobRunId = runId;
          active.jobWorkflow = workflow;
          return;
        }
      }
      // Fallback: if an orchestrator turn for this job is in flight without a
      // bound jobRunId yet, attach the job run started on its job.
      for (const active of activeByKey.values()) {
        if (active.jobId === jobId && active.orchRunId && !active.jobRunId) {
          active.jobRunId = runId;
          active.jobWorkflow = workflow;
          return;
        }
      }
    },

    async onRunSettled(info) {
      if (closed) return;
      for (const active of [...activeByKey.values()]) {
        if (active.jobRunId && active.jobRunId === info.runId) {
          await finalizeEdit(active, info);
          continue;
        }
        if (active.orchRunId && active.orchRunId === info.runId) {
          if (info.status !== "success" && !active.jobRunId) {
            await finalizeEdit(active, info);
          } else if (active.jobRunId) {
            // Orchestrator launched a child job run; wait for the job run to finish.
            if (active.jobSettled) {
              await finalizeEdit(active, active.jobSettled);
            }
          } else {
            // Orchestrator finished without launching a separate job run.
            await finalizeEdit(active, info);
          }
        }
      }

      // Kick any waiting artifacts whose job or conversation just freed up.
      for (const [key, target] of [...waitingByKey.entries()]) {
        if (
          (info.job && target.jobId === info.job) ||
          (info.session && target.conversationId === info.session)
        ) {
          clearRetry(key);
          void drain(target.jobId, target.artifactId);
        }
      }
    },

    close() {
      closed = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      waitingByKey.clear();
      activeByKey.clear();
      actorByEditId.clear();
    },
  };
}
