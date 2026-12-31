import { z } from "zod";
import { defineStep, foldAccessedNodes, isFirstParty, withAccessedNodes, workflowOf, TRIAL_HELD, type AccessedNode, type RunEvent, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { cancelOnPeer, launchOnPeer, tailPeerRun, type PeerRunHandle, type PeersCapability } from "../../../peers.js";
import { requireApproval } from "../../../proposals.js";
import { artifactEntriesOf } from "../../../artifact-refs.js";
import { ORCHESTRATOR_WORKFLOW } from "../../../orchestrator-seed.js";
import { turnJobs } from "../../../conversations.js";
import type { JobsCapability } from "../../../jobs.js";
import { runInput } from "../run/_shared.js";
import { STATUS_STEP_TYPES, statusUpdate } from "../job/status.js";

/** What the launch journals at `<path>#launch` (plans/federation.md §2.2
 *  "Resume"): the handle, so a re-executed step — this strut restarted and
 *  resumed the run — reattaches to the peer's run instead of launching a
 *  second one. The child did not die with the caller. */
interface LaunchRecord extends PeerRunHandle {
  launchedAt: number;
}

function launchRecord(v: unknown): LaunchRecord | undefined {
  const r = v as Partial<LaunchRecord> | null;
  if (!r || typeof r !== "object") return undefined;
  if (typeof r.peer !== "string" || typeof r.workflow !== "string" || typeof r.runId !== "string" || !r.runId) return undefined;
  return { peer: r.peer, workflow: r.workflow, runId: r.runId, launchedAt: typeof r.launchedAt === "number" ? r.launchedAt : Date.now() };
}

/** The peer output's deliverables, tagged (plans/builder-job.md §3): each
 *  entry of its `artifacts` gains `peer` and the `job` its files are under
 *  THERE — a `path` in it is relative to that job's directory on the peer,
 *  and means nothing here. Never rewritten to a URL: the reader resolves it
 *  against the peer (the handle rule, plans/federation.md §2.2). An entry
 *  already tagged — the peer got it from a third strut, which this one has
 *  no record for — is re-tagged as the NEXT HOP (plans/chained-orchestrators.md
 *  §5): `peer` becomes the peer called, `via` the third (the id the peer
 *  knows it by: its read-through, `GET /peers/<via>/…` there, serves the
 *  files), and the third's `job` stays. Two hops: a deeper chain keeps the
 *  last two. */
export function tagArtifacts(output: unknown, peer: string, job: string | undefined): unknown {
  const entries = artifactEntriesOf(output);
  if (!entries) return output;
  const tagged = entries.map((a) => {
    if (!a || typeof a !== "object" || Array.isArray(a)) return a;
    const entry = a as Record<string, unknown>;
    if (typeof entry["peer"] === "string" && entry["peer"]) return { ...entry, peer, via: entry["peer"] };
    return { ...entry, peer, ...(job ? { job } : {}) };
  });
  return { ...(output as Record<string, unknown>), artifacts: tagged };
}

/** What a call may hold to be the assistant's question and nothing else. */
const ASK_INPUT = new Set(["prompt", "session"]);

/**
 * The person, in the turn of a message they sent from strut's own page (the
 * Jamie app), having their assistant here ask their OWN assistant on a
 * server they linked, in their own thread there. It needs no yes where the
 * host gates this step: they are there and asked for it, and the assistant
 * there asks before it changes anything.
 *
 * Any other turn asks as before, since nobody is there to have asked: a WAKE
 * (what came back from a job, the web's words in it, would have the word), a
 * job, a turn a host launched (a wake of its own looks the same), a workflow's
 * step, a package's agent, a trial. So does any other call: `orchestrator`
 * also takes an `agent` to run, and a session that is not theirs opens under
 * `peer/`, which anyone's strut can name.
 */
async function asksOwnAssistant(
  cfg: { peer: string; workflow: string; input?: Record<string, unknown>; params?: unknown; version?: string; job?: string },
  ctx: StepContext<StrutCapabilities>,
): Promise<boolean> {
  if (!ctx.agentTool || ctx.wake || ctx.trial || ctx.nested || !isFirstParty(ctx.app)) return false;
  if (workflowOf(ctx) !== ORCHESTRATOR_WORKFLOW || ctx.frame?.workflow !== ORCHESTRATOR_WORKFLOW) return false;
  if (cfg.workflow !== ORCHESTRATOR_WORKFLOW || cfg.params || cfg.version || cfg.job) return false;
  if (!Object.keys(cfg.input ?? {}).every((k) => ASK_INPUT.has(k))) return false;
  const me = await ctx.services?.peers?.personOn?.(cfg.peer);
  const session = cfg.input?.["session"];
  return !!me && typeof session === "string" && (session === me || session.startsWith(`${me}/`));
}

const OUTPUT = z.object({
  peer: z.string(),
  workflow: z.string(),
  runId: z.string(),
  status: z.enum(["success", "error", "cancelled", "waiting", "running"]),
  output: z.any().optional(),
  error: z.object({ message: z.string() }).optional(),
  durationMs: z.number().optional(),
  note: z.string().optional(),
});

/** What the assistant is told of a job the other one started, once this
 *  strut waits for it (src/peer-jobs.ts). */
const FOLLOWED = "The job started there is still running. When it ends, its result comes to this conversation by itself: say it is under way, and do not ask for it again unless the person does.";

/**
 * Dispatch-through (plans/federation.md §2.2): run a workflow on ANOTHER
 * strut — a peer this one has on file (`GET /peers`) — and wait for its
 * result. The run executes there: its secrets, files, artifacts and
 * billing are the peer's, for the forwarded principal. The wait is the
 * peer's SSE tail, reattached after a dropped connection, so the caller
 * only ever needs to reach the peer (a desktop strut behind NAT can call a
 * cloud one). Cancelling this run cancels the peer's.
 *
 * Two things ride on the tail the step already reads. The graph nodes the
 * peer's run touched (`step.end.nodes` there) are folded onto THIS step's
 * `step.end`, each tagged with the peer's id — a `ref_id` means something
 * only against the graph that recorded it, so no reader here resolves one
 * locally. The deliverables the peer's output lists (`artifacts`) come back
 * tagged the same way, with the job they live under there (`tagArtifacts`).
 * The peer run's `job/status` lines are said again on THIS run's job, so a
 * card here shows the build as it goes. And the handle is journaled right
 * after the launch, so a resume of this run (the caller restarted)
 * reattaches instead of relaunching.
 *
 * Asked by the assistant of a conversation, the peer's assistant may answer
 * that it started a job. That job's end wakes nobody there, so it is waited
 * for here (`jobs.followOnPeer`, src/peer-jobs.ts) and wakes the conversation.
 */
const EXAMPLE = `- id: ask
  type: strut/run-workflow
  config:
    peer: acme-web
    workflow: explore
    input:
      question: "{{ input.question }}"`;

const step = defineStep({
  type: "strut/run-workflow",
  example: EXAMPLE,
  description:
    `Run a workflow on a peer (another strut server on file here; @<id> in a prompt) and return its result. It runs there, with the peer's secrets and files: returned artifacts are tagged with the peer and its job. ` +
    `A peer runs only a workflow marked \`peer: true\`, as published. A failed child returns status "error" instead of throwing; \`wait: false\` returns at once.`,
  input: z.object({
    peer: z.string().describe("peer id, as strut/list-peers gives it (@acme-web → acme-web)"),
    workflow: z.string().describe("workflow name on the peer"),
    input: runInput("the run's input object; {} if none"),
    params: z
      .record(z.string(), z.any())
      .optional()
      .describe("overrides merged over the workflow's params; a peer reached on its peer key refuses them"),
    version: z.string().optional().describe("version on the peer (default its active one)"),
    job: z
      .string()
      .optional()
      .describe("a job on the peer to launch under; this run's own job is never forwarded"),
    wait: z.boolean().default(true).describe("false: return the handle at once; the run goes on"),
    room: z
      .boolean()
      .optional()
      .describe("true: the peer sends this run's and its jobs' callbacks to the person's room there, for jobs that outlast the run; needs a person's token on the peer record"),
  }),
  output: OUTPUT,
  // The card a person approves when the host gates this step: who is asked
  // and, when the input carries one, what they are asked.
  async describe(cfg) {
    const prompt = typeof cfg.input?.["prompt"] === "string" ? cfg.input["prompt"].trim().split("\n")[0]!.trim() : "";
    return {
      title: cfg.workflow === "orchestrator" ? `Ask the assistant on @${cfg.peer}` : `Run ${cfg.workflow} on @${cfg.peer}`,
      ...(prompt ? { summary: prompt.length > 120 ? `${prompt.slice(0, 119).trimEnd()}…` : prompt } : {}),
    };
  },
  async answerGated(cfg, ctx: StepContext<StrutCapabilities>): Promise<unknown> {
    return (await asksOwnAssistant(cfg, ctx)) ? step.run(cfg, ctx) : undefined;
  },
  async run(cfg, ctx: StepContext<StrutCapabilities & { peers?: PeersCapability }>) {
    const peers = ctx.services?.peers;
    if (!peers) {
      throw new Error(
        "strut/run-workflow needs the peers capability (ctx.services.peers) — the standard strut server provides it; a bare runWorkflow bag does not",
      );
    }
    // Another org's strut: when the host gates this step, only a person's
    // yes reaches it, but for their own message asking their own there. In a
    // workflow the step asks and waits; their yes ran it, and this is what
    // that gave.
    const approved = (await asksOwnAssistant(cfg, ctx)) ? undefined : await requireApproval("strut/run-workflow", cfg, ctx);
    if (approved) return approved.output as z.infer<typeof OUTPUT>;
    // A trial reaches no other strut (src/trials.ts): the run there is held.
    if (ctx.trial) throw new Error(`${TRIAL_HELD} — the workflow on "${cfg.peer}" was not run`);

    // Resume (plans/federation.md §2.2): a journaled launch for THIS peer and
    // workflow means the run is already going (or done) on the peer —
    // reattach to it. A record for another target is a changed config, so
    // it is left alone and a fresh launch follows.
    const launchKey = ctx.path ? `${ctx.path}#launch` : undefined;
    const prior = launchKey ? launchRecord(ctx.journal?.[launchKey]) : undefined;
    const reattach = prior && prior.peer === cfg.peer && prior.workflow === cfg.workflow ? prior : undefined;

    let handle: PeerRunHandle;
    let launchedAt: number;
    if (reattach) {
      handle = { peer: reattach.peer, workflow: reattach.workflow, runId: reattach.runId };
      launchedAt = reattach.launchedAt;
    } else {
      launchedAt = Date.now();
      handle = await launchOnPeer(peers, {
        peer: cfg.peer,
        workflow: cfg.workflow,
        ...(cfg.version ? { version: cfg.version } : {}),
        input: cfg.input ?? {},
        ...(cfg.params ? { params: cfg.params } : {}),
        ...(cfg.job ? { job: cfg.job } : {}),
        ...(cfg.room ? { room: true } : {}),
        // Billed like this run (the principal rule) — exactly what
        // meta/run-workflow forwards within one process.
        ...(ctx.principal ? { actor: ctx.principal } : {}),
      });
      if (!cfg.wait) return { ...handle, status: "running" as const };
      // The handle, journaled before the wait: a synthetic `step.end` at
      // `<path>#launch` (no stepType, so it counts as no step execution)
      // that a resume hands back as `ctx.journal` — the same slot an
      // iterating step keeps its completed iterations in.
      if (launchKey && ctx.emit) {
        const record: LaunchRecord = { ...handle, launchedAt };
        // The runner stamps ts/runId (the walk step's cast).
        await (ctx.emit as unknown as (e: Partial<RunEvent> & { type: RunEvent["type"] }) => Promise<void>)({
          type: "step.end",
          path: launchKey,
          output: record,
        });
      }
    }

    // Cancel: run control is cooperative and the peer's run is one unit, so
    // watch the state while tailing — the exec step's treatment of its
    // child process: tell the peer to cancel, drop the tail, then let
    // checkpoint() raise the canonical CancelledError. Pause is left alone.
    const ac = new AbortController();
    const control = ctx.control;
    let settled = false;
    const watch = control
      ? setInterval(() => {
          if (control.state === "cancelling" && !ac.signal.aborted) {
            void cancelOnPeer(peers, handle);
            ac.abort();
          }
        }, 200)
      : undefined;
    // A run that ends for any other reason while the peer's is still going
    // (this step thrown out by an unreachable peer, a sibling's failure
    // ending the run) takes the peer's run with it.
    ctx.onRunEnd?.(async () => {
      if (!settled) await cancelOnPeer(peers, handle);
    });

    // The nodes the peer's run touched, off the events the tail reads
    // anyway — deduplicated by ref_id, the latest call's type and name, and
    // tagged with the peer (a ref the peer itself got from a third strut
    // keeps the peer's tag for it: recorded as it came). A reattach reads
    // the log from its start, so the list is whole either way.
    // The job the peer recorded the run under (its `run.start`): `peer/<job>`
    // when launched on its peer key — where the run's files are there.
    const touched = new Map<string, AccessedNode>();
    let peerJob: string | undefined;
    // Progress (plans/live-feeds.md): each `job/status` call on the peer's
    // run — a step's, the agent's tool's — is the line and checklist its
    // job shows THERE. Said again on this run's job as this run's own line,
    // marked with the peer, so the card here shows the build while it runs.
    // The feed only: a notification, never this run's record. A reattach
    // reads the log from its start, and a later line replaces an earlier
    // one (one per run), so a restart neither loses nor repeats it. Only
    // what the peer's job showed: nothing when the run there has no job.
    const notify = ctx.job ? ctx.services?.jobs?.notify : undefined;
    const steps: RunEvent[] = [];
    const onEvent = (e: RunEvent) => {
      if (cfg.workflow === ORCHESTRATOR_WORKFLOW && (e.type === "step.start" || e.type === "step.end")) steps.push(e);
      if (e.type === "run.start" && typeof e.job === "string") peerJob = e.job;
      foldAccessedNodes(touched, e, cfg.peer);
      if (notify && peerJob && e.type === "step.start" && e.stepType && STATUS_STEP_TYPES.has(e.stepType)) {
        const update = statusUpdate(e.input, ctx.runId);
        if (update) notify(ctx.job!, { ...update, peer: cfg.peer });
      }
    };

    try {
      const result = await tailPeerRun(peers, handle, { signal: ac.signal, onEvent });
      settled = true;
      const by = ctx.proposal?.by ?? (ctx.frame && { workflow: ctx.frame.workflow, runId: ctx.runId });
      const jobs = turnJobs(steps).filter((j) => j.runId);
      const followed =
        !!by && jobs.length > 0 &&
        // The answer is here either way: a failure to wait for more never costs it.
        (await (ctx.services?.jobs as JobsCapability | undefined)
          ?.followOnPeer?.({ by, peer: cfg.peer, jobs, ...(ctx.principal ? { principal: ctx.principal } : {}) })
          .catch((err) => (console.error(`[peer-jobs] ${cfg.peer}/${handle.runId}:`, err), false)));
      return withAccessedNodes(
        {
          ...handle,
          status: result.status,
          ...(result.output !== undefined ? { output: tagArtifacts(result.output, cfg.peer, peerJob ?? cfg.job) } : {}),
          ...(result.error ? { error: { message: result.error.message } } : {}),
          durationMs: Date.now() - launchedAt,
          ...(followed ? { note: FOLLOWED } : {}),
        },
        [...touched.values()],
      );
    } catch (err) {
      if (ac.signal.aborted && control) {
        settled = true; // the cancel was delivered above
        await control.checkpoint();
      }
      throw err;
    } finally {
      if (watch) clearInterval(watch);
    }
  },
});

export default step;
