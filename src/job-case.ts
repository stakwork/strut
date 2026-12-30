/**
 * A PAST JOB AS A TEST CASE: the job's first turn (the `job` or `builder`
 * workflow, and the input that turn was launched with) and `cut`, when it
 * was asked. A trial of the case puts today's pages to that job's situation.
 * It sees the server as it was at the cut (`RunTrial.cut`): its job lookups
 * and run reads, its Recent Work, its checkouts, the graph (src/graph/cut.ts)
 * and the conversations. The pages it is told to follow it reads as they are
 * now (`RunTrial.pages`): those the test is about, and those the job's own
 * turn read (`read`). Any other page made since is not there, one strut
 * ships included (`conceptFilesAsOf`), and a run that could not read one of
 * `read` is not started (src/trials.ts `sampleRun`). It writes nothing to the
 * graph and publishes nothing (`doorsAsOf`). Like any trial it is one turn
 * and starts nothing, so a Plan job ends where it asks the person
 * for their go, with its plan and Requirements card written.
 *
 * `pages`: the pages that turn touched and those the case's runs read since,
 * so a test of a page change runs it only when it read a changed page.
 *
 * Not carried: the files the person sent with the request.
 */
import type { AppsCapability } from "./apps/apps.js";
import { readMigrations } from "./apps/data.js";
import type { AuthoringCapability } from "./authoring.js";
import type { BranchesCapability } from "./branches.js";
import type { NodeClaimsCapability } from "./capabilities.js";
import type { ClaimListing } from "./claims-authoring.js";
import type { Case } from "./claims-schemas.js";
import type { ConceptFiles } from "./concept-seed.js";
import type { ConceptSources } from "./concept-sources.js";
import type { ConversationsCapability } from "./conversations.js";
import type { RunEvent } from "./core.js";
import type { GraphBackend } from "./graph/backend.js";
import { readsOnly, refuseInReplay, type GraphCut } from "./graph/cut.js";
import { composeNodeKey } from "./graph/node-writer.js";
import { withCut } from "./graph/scope.js";
import { CONCEPT_TYPE } from "./graph/seed-types.js";
import type { JobIndex } from "./job-index.js";
import { JOB_WORKFLOWS, jobRoot, readJobRecord } from "./jobs.js";
import { conceptUse, runConcepts } from "./run-concepts.js";
import { ofSample, type TrialCaller } from "./runs.js";
import type { RunStore } from "./store.js";
import type { TrialsCapability } from "./trials.js";

/** What a turn's launch carries that ties it to that job, not to the
 *  request: its thread (the job's own, with the job's whole history) and a
 *  host's own folder. */
const NOT_THE_REQUEST = new Set(["session", "cwd"]);

/** The case `job` makes, or why it makes none. */
export async function caseFromJob(
  deps: { dataDir: string; getRunEvents(workflow: string, runId: string): Promise<RunEvent[]> },
  job: string,
): Promise<Case | { error: string }> {
  const rec = await readJobRecord(jobRoot(deps.dataDir, job)).catch(() => null);
  if (!rec) return { error: `no job "${job}"` };
  const first = rec.runs?.find((r) => !r.parentRunId && (JOB_WORKFLOWS as readonly string[]).includes(r.workflow));
  if (!first) return { error: `job "${job}" has no turn to test` };
  const events = await deps.getRunEvents(first.workflow, first.runId).catch(() => [] as RunEvent[]);
  const start = events.find((e) => e.type === "run.start");
  const launched = start?.input as Record<string, unknown> | undefined;
  if (!launched || typeof launched !== "object" || Array.isArray(launched) || typeof launched["prompt"] !== "string" || !launched["prompt"]) {
    return { error: `the first turn of job "${job}" has no request to test` };
  }
  // The earliest of the job's record and its first turn: nothing the job did comes before it.
  const times = [rec.createdAt, start?.ts, first.at].map((t) => (t ? Date.parse(t) : NaN)).filter(Number.isFinite);
  if (!times.length) return { error: `job "${job}" does not say when it was asked` };
  // The pages that turn read: a change to another page cannot change it.
  const used = runConcepts(events).filter((c) => !c.peer);
  const pages = [...new Set(used.map((c) => c.name))];
  // The runs it started, and theirs: what they wrote is the job's work too.
  const its = new Set([first.runId]);
  const logs = [events];
  for (const r of rec.runs ?? []) {
    if (!r.parentRunId || !its.has(r.parentRunId)) continue;
    its.add(r.runId);
    logs.push(await deps.getRunEvents(r.workflow, r.runId).catch(() => [] as RunEvent[]));
  }
  // Those it was itself handed or opened, by a name each can be read by.
  const read = pagesRead(events, pagesWritten(logs));
  return {
    workflow: first.workflow,
    input: Object.fromEntries(Object.entries(launched).filter(([k]) => !NOT_THE_REQUEST.has(k))),
    cut: new Date(Math.min(...times)).toISOString(),
    ...(pages.length ? { pages } : {}),
    read,
  };
}

/** The steps, and an agent's tools of the same names, that hand a turn a page
 *  or open one. Any other that reports a page listed it, wrote it, or passes
 *  on what a run it started touched (`meta/run-workflow`). */
const PAGE_READS = new Set(["context_concept", "context_memory", "context_pages", "graph_graph_get", "graph_graph_get_batched"]);
const toolName = (stepType: string) => stepType.replace(/^tool:/, "").replace(/[/-]/g, "_");
const readsPage = (stepType: string) => PAGE_READS.has(toolName(stepType));
/** `context/memory` reports its root first, then the pages picked for that one message: what is
 *  known here, not how the work is done, as the pages `context/pages` hands over are. */
const isPicked = (n: { by: string; nth: number }) => toolName(n.by) === "context_memory" && n.nth > 0;

/** Each node a log's steps reported, with the step's type and its place among that step's. */
const touched = (events: readonly RunEvent[]) =>
  events.flatMap((e) =>
    e.type === "step.end" && Array.isArray(e["nodes"])
      ? (e["nodes"] as Array<{ ref_id?: unknown; node_type?: unknown; name?: unknown; peer?: unknown }>).map((n, nth) => ({ ...n, by: String(e["stepType"] ?? ""), nth }))
      : [],
  );

/** What a turn (the first log) and the runs it started wrote, by `ref_id`.
 *  Where one of those has no log left to say, all that the turn passed on from them. */
function pagesWritten(logs: readonly RunEvent[][]): Set<unknown> {
  const blind = logs.some((l) => !l.length);
  const wrote = (stepType: string) => {
    const use = conceptUse(stepType);
    return use === "proposed" || (blind && use === "opened" && !readsPage(stepType));
  };
  return new Set(logs.flatMap(touched).filter((n) => wrote(n.by)).map((n) => n.ref_id));
}

/** The names of the pages a turn's own steps read, but for those in `wrote`
 *  and those only picked for it: one missing now refuses the whole replay
 *  (src/trials.ts `sampleRun`), and one picked is no rule the turn went by. */
function pagesRead(events: readonly RunEvent[], wrote: ReadonlySet<unknown>): string[] {
  const read = touched(events).filter((n) => n.node_type === CONCEPT_TYPE && !n.peer && readsPage(n.by) && !isPicked(n) && !wrote.has(n.ref_id));
  return [...new Set(read.flatMap((n) => (typeof n.name === "string" && n.name.trim() ? [n.name.trim()] : [])))];
}

/** Whether something made at `createdAt` is past a run's cut: made then or
 *  later. Something with no time is from before times were kept. */
export function pastCut(cut: string | undefined, createdAt: string | undefined): boolean {
  if (!cut || !createdAt) return false;
  const at = Date.parse(createdAt);
  const c = Date.parse(cut);
  return Number.isFinite(at) && Number.isFinite(c) && at >= c;
}

/**
 * The job lookups (job/list, job/get, job/read, Recent Work's jobs) of a run
 * with a cut: a job made at the cut or later is not there, as it was not
 * then (the job being tested, other tests' jobs, anything since), except the
 * run's own job, `own`. A list leaves it out; a get, its runs and its files
 * answer "not found". The bag's own object is never changed.
 */
export function jobsAsOf<J extends Partial<JobIndex>>(jobs: J, cut: string, own?: string): J {
  const gone = (j: { job: string; createdAt?: string } | null | undefined) => !!j && j.job !== own && pastCut(cut, j.createdAt);
  const seen = async (job: string) => {
    const view = await jobs.get?.(job);
    return !!view && !gone(view);
  };
  const view: Partial<JobIndex> = {
    // The list itself leaves them out, before its `limit`: cut afterwards, a
    // page of the newest would be all later jobs, and the older ones missed.
    ...(jobs.list ? { list: (opts) => jobs.list!({ ...opts, asOf: { cut, ...(own ? { own } : {}) } }) } : {}),
    ...(jobs.get ? { get: async (job, opts) => {
      const v = await jobs.get!(job, opts);
      return gone(v) ? null : v;
    } } : {}),
    ...(jobs.runs ? { runs: async (job) => ((await seen(job)) ? jobs.runs!(job) : null) } : {}),
    ...(jobs.read ? { read: async (job, path, opts) => ((await seen(job)) ? jobs.read!(job, path, opts) : null) } : {}),
  };
  // Whatever else it offers (launch, budget, …) stays: a plain object is
  // copied (so a later spread of it keeps every method), anything else is
  // seen through.
  return Object.getPrototypeOf(jobs) === Object.prototype ? { ...jobs, ...view } : Object.assign(Object.create(jobs) as J, view);
}

/** Why a read is off in a run with a cut, for one that cannot be held to it. */
export const pastTestRefusal = (what: string, instead = "") =>
  `${what} is off in a test on a past job: the run sees this server as it was when that job began, and this would show what came after${instead ? ` — ${instead}` : ""}`;

/** The doors a run publishes and writes through, beside its graph. */
interface Doors {
  authoring?: AuthoringCapability;
  apps?: AppsCapability;
  branches?: BranchesCapability;
  conceptSources?: ConceptSources;
  trials?: TrialsCapability;
  nodeClaims?: NodeClaimsCapability;
}

/**
 * Those doors in a run with a cut, each left with its reads and the runs it
 * starts, which replay the job too: any other method is refused, saying why
 * (`readsOnly`, src/graph/cut.ts; the graph's own are scope.ts `withCut`'s).
 * Two things stay the run's to do. The claims about its own job, their checks
 * and evidence: every job is asked for them. And to verify, resume or stop a
 * run of its own sample: one resumed that is not would go on live.
 */
export function doorsAsOf(bag: Doors, by: TrialCaller, store: Pick<RunStore, "getRunStart">): Doors {
  /** `part`'s method `k` where `mine` says so of its arguments, refused elsewhere. */
  const when = <T extends object, K extends keyof T>(part: T, k: K, mine: (...args: T[K] extends (...a: infer A) => unknown ? A : never) => boolean | Promise<boolean>) =>
    ({ [k]: async (...args: Parameters<typeof mine>) => ((await mine(...args)) ? (part[k] as (...a: unknown[]) => unknown)(...args) : refuseInReplay()) }) as unknown as Pick<T, K>;
  const a = bag.authoring;
  const ownJob = (s: { kind: string; name: string }) => !!by.trialJob && s.kind === "job" && s.name === by.trialJob;
  // By the id of a claim about the job, or of one of its checks. None about
  // anything else is among them: `attachClaim` is refused.
  const ownClaim = async (id: string) => {
    if (!by.trialJob) return false;
    const { claims } = (await a!.listClaims({ kind: "job", name: by.trialJob })) as { claims?: ClaimListing[] };
    return !!claims?.some((c) => c.id === id || c.checks.some((k) => k.id === id));
  };
  const ownRun = async (workflow: string, runId: string) => ofSample(await store.getRunStart(workflow, runId).catch(() => null), by);
  const apps = bag.apps;
  return {
    ...(a
      ? {
          authoring: readsOnly(
            a,
            ["listSteps", "searchSteps", "getStep", "runStep", "listWorkflows", "recentWorkflows", "getWorkflow", "validateWorkflow", "runWorkflow", "listSecrets", "listClaims"],
            {
              // Its own sample's runs are told by the case and the job.
              listRuns: (name, limit, _by, trials) => a.listRuns(name, limit, by, trials),
              getRun: (name, runId, opts) => a.getRun(name, runId, opts, by),
              searchRuns: (name, pattern, opts) => a.searchRuns(name, pattern, opts, by),
              ...when(a, "verifyRun", ownRun),
              ...when(a, "resumeRun", ownRun),
              ...when(a, "controlRun", ownRun),
              ...when(a, "verifyJob", (job) => job === by.trialJob),
              ...when(a, "addClaim", (claim) => claim.subjects.every(ownJob)),
              ...when(a, "editClaim", ownClaim),
              ...when(a, "retireClaim", ownClaim),
              ...when(a, "addCheck", ownClaim),
              ...when(a, "editCheck", ownClaim),
              ...when(a, "retireCheck", ownClaim),
              ...when(a, "addEvidence", (e) => ownClaim(e.claim)),
            },
          ),
        }
      : {}),
    ...(apps
      ? {
          apps: readsOnly(
            apps,
            ["list", "get", "manifestOf", "origin", "versionDir", "build", "getDir", "errorsOf", "calls", "previewOf", "checkout", "init", "releases", "grantsOf", "templates", "buildDeps"],
            // A look at a directory makes the graph types and the tables it declares, as a publish does.
            when(apps, "preview", async (dir) => !(await apps.getDir(dir)).manifest?.data?.graph && !(await readMigrations(dir)).length),
          ),
        }
      : {}),
    ...(bag.branches ? { branches: readsOnly(bag.branches, ["load", "list", "get"]) } : {}),
    ...(bag.conceptSources ? { conceptSources: readsOnly(bag.conceptSources, ["fromGit", "fromGitByRef", "fromGitByRefs", "pageOf"]) } : {}),
    ...(bag.trials ? { trials: readsOnly(bag.trials, ["checks", "sample", "isEvalJob", "markEval"]) } : {}),
    // A claim's status is worked out from every finding, those since the cut too.
    ...(bag.nodeClaims
      ? { nodeClaims: readsOnly(bag.nodeClaims, [], { list: async () => Promise.reject(new Error(pastTestRefusal("node/claims"))) }) }
      : {}),
  };
}

/**
 * The pages strut ships, read from their files, in a run with a cut: a page
 * the graph holds and the cut hides has no file to stand in for it, on its
 * own or in another's list. One no graph holds, and one the run reads as it
 * is now (`GraphCut.pages`), is its file, as in any run. When the graph
 * cannot say, there is none.
 */
export function conceptFilesAsOf(files: ConceptFiles, graph: GraphBackend, cut: GraphCut): ConceptFiles {
  const then = withCut(graph, cut);
  const seen = async (name: string): Promise<boolean> => {
    if (cut.pages?.includes(name)) return true;
    try {
      const schema = await graph.schemas.schema(CONCEPT_TYPE);
      if (!schema) return true;
      const key = composeNodeKey(schema, { name });
      return !(await graph.reader.getNodeByKey(CONCEPT_TYPE, key)) || !!(await then.reader.getNodeByKey(CONCEPT_TYPE, key));
    } catch {
      return false;
    }
  };
  const those = async <T>(all: T[], name: (x: T) => string): Promise<T[]> => {
    const keep = await Promise.all(all.map((x) => seen(name(x))));
    return all.filter((_, i) => keep[i]);
  };
  return {
    async get(nameOrRef) {
      const page = await files.get(nameOrRef);
      if (!page || !(await seen(page.name))) return undefined;
      return { ...page, children: await those(page.children, (c) => c.name), parents: await those(page.parents, (p) => p) };
    },
  };
}

/**
 * The conversations of a run with a cut: one begun at the cut or later is not
 * there, nor is a turn begun then or later, and a row says what it said
 * before them (`asOf`, src/conversations.ts). What changes one is off: a
 * fork would copy every turn, and a test changes no one's conversation.
 */
export function conversationsAsOf(conversations: ConversationsCapability, cut: string): ConversationsCapability {
  const off = async () => {
    throw new Error("a test on a past job changes no conversation: it reads them as they were when that job began");
  };
  return {
    ...(conversations.start ? { start: (q) => conversations.start!(q) } : {}),
    list: (q, by) => conversations.list({ ...q, asOf: cut }, by),
    get: (q, by) => conversations.get({ ...q, asOf: cut }, by),
    changed: (since) => conversations.changed(since, cut),
    update: off,
    fork: off,
    link: off,
  };
}
