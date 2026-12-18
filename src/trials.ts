/**
 * Trials and tests: how often a rule holds, and whether a change to a page
 * makes the difference (plans/claim-trials.md).
 *
 * A CASE is one input to a workflow, a `TestCase` node in the graph that
 * `TESTS` one or more claims about Concepts (src/graph/claims.ts). Its id is
 * a hash of the two, so the same case is one node however many claims it
 * tests. A TRIAL runs a claim's cases as fresh runs (`RunTrial`, src/core.ts:
 * nothing a trial starts leaves it), and EVERY claim a case tests judges each
 * run of it whatever its checks' policy (src/verify.ts): one run, however
 * dear, feeds every claim it was written for. Each verdict is ordinary
 * evidence, on the version of the page the run read, naming the case.
 *
 * A case whose workflow is a job's (`JOB_WORKFLOWS`, src/jobs.ts) runs as a
 * JOB OF ITS OWN: a new id for each sample, so a tool that needs a job (a
 * pod) has one, and the job is closed once the sample is judged, which lets
 * go whatever it held (`deleteJob`). Strut knows nothing of what was held.
 *
 * A TEST is two wordings of one page run against the same checks: the page
 * as it is, and the page with a change. The other wording is read by its
 * runs on a Concept branch made for them (src/branches.ts) and dropped when
 * they end; the test itself is kept, both texts with it, so the diff and
 * its verdicts stay whatever the page becomes. A test never decides
 * anything: `use` puts the other wording on the page when a person asks.
 * Taking lines out and getting worse, and changing lines and getting
 * better, are the same record read from either side.
 *
 * Verdicts are counted by TEXT: a page version (src/graph/concept-version.ts)
 * names one wording, and every verdict on it counts, from a run on main or
 * from a run on one of that page's own tests. Status keeps reading per side
 * (plans/concept-evals.md ruling 4); this is the count beside it.
 *
 * On disk, under `<dataDir>/trials/`: `tests/<id>.json`. What is running is
 * in memory only: a restart forgets the samples not yet started, and
 * `sweep` drops the branch they left.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { branchNamespace, type BranchesCapability } from "./branches.js";
import { fileArtifactsCapability, type ArtifactsCapability } from "./capabilities.js";
import type { CheckSpecInput, ClaimsAuthoring } from "./claims-authoring.js";
import { caseSchema, type Case, type PageClaim } from "./claims-schemas.js";
import { renderConceptPage } from "./concept-seed.js";
import type { ConceptSources, ProposedCheckout } from "./concept-sources.js";
import type { RunResult, RunTrial, SampleScope, StepContext } from "./core.js";
import { leaksIn } from "./sample.js";
import type { Replay } from "./replay.js";
import { requestText, spentOf, type PairJudge, type PairsView } from "./pair-judge.js";
import { bootEnv } from "./env.js";
import type { GraphBackend } from "./graph/backend.js";
import { CLAIM_EDGES, SEALED_CLAIMS_NAMESPACE, TESTCASE_TYPE, canonicalParams, testCaseId, type ConceptVersionScope, type EvidenceRow, type SubjectRef } from "./graph/claims.js";
import { conceptVersionOf, readConceptTreeVersion, readConceptVersion } from "./graph/concept-version.js";
import { budgetSpentMessage, jobRoot, readJobRecord, type JobBudget } from "./jobs.js";
import { claimOf, conceptCheckSpec, type KnowledgeClaim } from "./knowledge.js";
import { pathInside } from "./links.js";
import { isAdminPage, sealedCaller } from "./sealed.js";
import type { Proposal } from "./proposals.js";
import type { RunStore } from "./store.js";

const CONCEPT = "Concept";
const PARENT_OF = "PARENT_OF";

/** The most samples of one case one call starts (`BUDGETED_MAX` on a job with budget left). */
export const TRIAL_N_MAX = 20;
/** The most cases one claim is tested by (`BUDGETED_MAX` on a job with budget left). */
export const CASES_MAX = 20;
/** What a job with budget left may ask for in place of `TRIAL_N_MAX` and
 *  `CASES_MAX`: a budget raises the caps, never removes them, since every
 *  sample is a run whatever it costs. */
export const BUDGETED_MAX = 100;
/** Default byte cap on retained deliverable files copied from a closed trial sample job (`STRUT_TRIAL_ARTIFACTS_MAX_BYTES`). */
export const DEFAULT_TRIAL_ARTIFACTS_MAX_BYTES = 50 * 1024 * 1024;
/** Trial runs in flight at once, across every batch. */
const CONCURRENCY = 4;
/** Who a claim strut's own page files carry is by. */
export const SEED_SPEAKER = "strut";
/** A test's branch: `test-<id>`. */
const TEST_BRANCH = "test-";

/** One verdict: a run a claim's check judged. */
export interface Sample {
  /** The run judged (a work's root), and the workflow it ran. */
  run: string;
  workflow?: string;
  supports: boolean;
  /** What the judge saw, in a line. */
  content?: string;
  /** When, epoch seconds. */
  at?: number;
  /** A trial's: the `TestCase` it replayed, by id. Absent on a person's own work. */
  case?: string;
  trial?: true;
  /** A trial's: how long its run took, in milliseconds, and what its model
   *  calls cost, in dollars (0 when none did), from the run's own summary
   *  (`durationMs`, `totals.cost`: its sub-agents and the runs it waited on
   *  included). Not a verdict: read beside one, so a change that passes as
   *  often in half the time shows. */
  ms?: number;
  cost?: number;
}

/** A case as a claim lists it: the `TestCase`'s id, the workflow and its input. */
export interface TestCase extends Case {
  id: string;
}

/** A claim on the page as its keeper reads it (its status, who wrote it:
 *  a seeder — `strut` — `ai`, a person; the newest evidence), with its
 *  cases, and its verdicts on the page's wording now: on the whole tree
 *  under it as it is now, when it has pages under it (`ChecksView.byTree`). */
export interface CheckView extends KnowledgeClaim {
  cases: TestCase[];
  samples: Sample[];
}

/** One Concept change in a multi-Concept `knowledge/test` (Contract §2):
 *  edit an existing Concept, add a new one (`parent` required), or remove one (`docs: null`). */
export interface ConceptChange {
  concept: string;
  /** New whole docs text; `null` removes the Concept on the branch. */
  docs: string | null;
  /** Optional description (for a new Concept, or updating an existing one). */
  description?: string;
  /** Parent Concept name (required when adding a new Concept). */
  parent?: string;
}

/** Snapshot of one Concept on a side of a multi-Concept test (`null` = absent/removed). */
export type SideSnapshot = { docs: string; description?: string; parent?: string } | null;

/** One wording (or tree state) of a test, with each claim's verdicts on it. */
export interface TestSide {
  version: string;
  docs: string;
  /** Whole-tree version of `root` on this side (multi-Concept tests). */
  treeVersion?: string;
  /** Per-Concept snapshots on this side (multi-Concept tests). */
  changes?: Record<string, SideSnapshot>;
  samples: Record<string, Sample[]>;
}

/** A test as the Concept reads it: the Concept's (or tree's) base against the other side. */
export interface TestView {
  id: string;
  at: string;
  by?: string;
  root?: string;
  from?: string;
  changes?: ConceptChange[];
  /** The base side: the Concept's wording now when `live`, else what it was when the test was made. */
  page: TestSide;
  /** The other wording (or changed tree). */
  change: TestSide;
  /** A test of cases made from past jobs: its replays judged in pairs, a row per case (src/pair-judge.ts). */
  pairs?: PairsView;
  /** One of the two is live now (or chained off unmodified main), so it can be run again and the other used. */
  live: boolean;
  /** Which side is the wording the test tried, the other being what it was
   *  tried against: `change` until it is used, then `page`. A rewording is
   *  drawn in that order. */
  tried: "page" | "change";
}

/** What is running: samples started and not yet judged. */
export interface Batch {
  id: string;
  concept: string;
  /** The test it runs, or the claim alone. */
  test?: string;
  claim?: string;
  total: number;
  done: number;
  /** Samples that could not be run or judged, in a line each. */
  errors: string[];
}

export interface ChecksView {
  concept: string;
  ref_id: string;
  /** The Concept's wording now, whole, and its version. */
  version: string;
  /** Whole-tree version (`readConceptTreeVersion`) of this Concept's subtree now. */
  treeVersion?: string;
  /** It has pages under it, so its checks' verdicts and status are read by
   *  `treeVersion`: an edit to any page under it starts a fresh count, as an
   *  edit to it does. A run that opens it is shown those pages to open, and
   *  a check on a root (every run of its tree opens it) judges them all. */
  byTree?: true;
  docs: string;
  /** The Concept's text comes from git (a seed, a package): `checkout` is where
   *  a change to it is written here, `why` why there is none. */
  fromGit?: { set: string; checkout?: string; why?: string };
  checks: CheckView[];
  /** Newest first. */
  tests: TestView[];
  running: Batch[];
  /** The last run here left samples with no verdict (a run that failed, a
   *  run that never opened the page, a judge that could not be reached): how
   *  many, and why, in a line. Gone when the next one starts. */
  problem?: string;
  /** Of those, the samples whose run never opened the page, by case id: a
   *  check on a Concept judges only work that read it. Gone with `problem`. */
  unopened?: Record<string, number>;
}

interface TestSideRecord {
  version: string;
  docs: string;
  treeVersion?: string;
  changes?: Record<string, SideSnapshot>;
}

/** A test on disk: the two wordings (or multi-Concept tree states), in the order they were made.
 *  Backward-compatible with legacy single-Concept `{ id, concept, createdAt, sides: [{ version, docs }, ...] }` records. */
interface TestRecord {
  id: string;
  concept: string;
  createdAt: string;
  by?: string;
  root?: string;
  from?: string;
  /** Main's subtree version when the climb chain began (for `from:` liveness). */
  originTreeVersion?: string;
  changes?: ConceptChange[];
  /** The base side then, and the changed side. */
  sides: [TestSideRecord, TestSideRecord];
}

type Fail = { error: string };

/** One sample to run: the case, the claims that judge it, optional branch and routing-miss `root`. */
/** Two judge calls per pair (each order), at about this much each: a
 *  guess, since no judge has run before the test (plans/job-evals.md item 6). */
export const JUDGE_CALL_USD = 0.05;
export const JUDGE_CALL_MS = 60_000;

/** What a test would cost and take, before it starts (`test { estimate }`). */
export interface TestEstimate {
  replays: number;
  /** Pairs the judge compares: a case made from a past job, per side. */
  pairs: number;
  /** Each replay at its original's cost, plus two judge calls a pair. */
  costUsd: number;
  /** The replays in waves of `CONCURRENCY` (each wave as long as its longest), then the last pair's judge. */
  ms: number;
  /** Replays whose case has no original's cost and time (a written case, not a past job's): counted as nothing. */
  unknown: number;
  cases: Array<{ case: string; request: string; replays: number; costUsd?: number; ms?: number }>;
}

/** Pure: a test's estimate from the samples it would run, in their order. */
export function estimateTest(samples: ReadonlyArray<{ case: string; request: string; side?: "base" | "change"; costUsd?: number; ms?: number; paired?: boolean }>, waves = CONCURRENCY): TestEstimate {
  const cases = new Map<string, TestEstimate["cases"][number] & { base: number; change: number; paired: boolean }>();
  let costUsd = 0;
  let unknown = 0;
  for (const s of samples) {
    const c = cases.get(s.case) ?? { case: s.case, request: s.request, replays: 0, base: 0, change: 0, paired: !!s.paired, ...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}), ...(s.ms !== undefined ? { ms: s.ms } : {}) };
    c.replays++;
    if (s.side) c[s.side]++;
    cases.set(s.case, c);
    if (s.costUsd === undefined) unknown++;
    else costUsd += s.costUsd;
  }
  const pairs = [...cases.values()].reduce((n, c) => n + (c.paired ? Math.min(c.base, c.change) : 0), 0);
  let ms = 0;
  for (let i = 0; i < samples.length; i += waves) ms += Math.max(0, ...samples.slice(i, i + waves).map((s) => s.ms ?? 0));
  if (pairs) ms += 2 * JUDGE_CALL_MS;
  costUsd += pairs * 2 * JUDGE_CALL_USD;
  return {
    replays: samples.length,
    pairs,
    costUsd: Math.round(costUsd * 100) / 100,
    ms,
    unknown,
    cases: [...cases.values()].map(({ base: _b, change: _c, paired: _p, ...c }) => c),
  };
}

/** A test's end, for the job that asked (its `budgetJob`): plans/job-evals.md Contracts. */
export interface TestDone {
  kind: "test-done";
  test: string;
  /** The job whose budget the test spent: the one that is woken. */
  job: string;
  summary: { wins: number; losses: number; same: number; p?: number; costUsd: number };
}

/** Pure: the turn a test's end sends the job that asked: a line, then the wake as data. */
export function testDonePrompt(done: TestDone): string {
  const s = done.summary;
  return (
    `[test-done] Test ${done.test} finished: every pair is judged. The change won ${s.wins}, lost ${s.losses} and tied ${s.same}` +
    `${s.p !== undefined ? ` (sign test p = ${Math.round(s.p * 1000) / 1000})` : ""}; the test spent $${s.costUsd.toFixed(2)}.\n\n` +
    JSON.stringify({ kind: done.kind, test: done.test, summary: s })
  );
}

interface Sampled {
  c: TestCase;
  claims: string[];
  branch?: string;
  root?: string;
  /** A replay of a past request, in a clean room (src/sample.ts). */
  sample?: SampleScope;
  /** A test's side the sample runs (none: a trial of the claim alone, the page as it is). */
  side?: "base" | "change";
}

export interface TrialsCapability {
  /** A Concept's checks, their verdicts and its tests; null when there is no such Concept. */
  checks(concept: string, opts?: { includeSealed?: boolean }): Promise<ChecksView | null>;
  /** A claim on a Concept: the standard check judges it unless custom `checks` are passed.
   *  `sealed: true` stores the Claim, Check(s), and Evidence in `SEALED_CLAIMS_NAMESPACE`,
   *  for a caller who may (`sealedCaller`). */
  addCheck(
    input: { concept: string; text: string; checks?: CheckSpecInput[]; sealed?: boolean },
    /** Who asks, read off the run's context (never the input): a person's
     *  admin page or a sealed harness may seal a claim; anyone else's is the
     *  AI's (`sealedCaller`, src/sealed.ts). */
    caller: StepContext,
  ): Promise<{ ok: true; id: string; existing?: true } | Fail>;
  /** The cases a claim is tested by, replaced whole: a case already written is the same
   *  node, linked; one taken away is unlinked from this claim alone. A `budgetJob` with budget left raises `CASES_MAX` to `BUDGETED_MAX`. */
  setCases(input: { claim: string; cases?: Case[]; fromJob?: string; budgetJob?: string }): Promise<{ ok: true; cases: TestCase[] } | Fail>;
  /** Run a claim's cases `n` times each on the Concept as it is. Returns at once.
   *  `budgetJob`: the job whose budget the samples spend — the job of the run
   *  that asked (`ctx.budgetJob`), so an experiment's trials are held to its
   *  budget (src/jobs.ts `budgetUsd`). */
  trial(input: { claim: string; n: number; root?: string; by?: string; budgetJob?: string }): Promise<{ ok: true; batch: Batch } | Fail>;
  /** Test a change: every check on the Concept (or tree), `n` samples a case on the
   *  changed side and the base topped up to as many. Supports single-Concept
   *  `{ concept, docs }`, multi-Concept `{ root?, changes, from? }`, or re-running
   *  an existing test `{ test }`. Returns at once. `budgetJob` as `trial`'s. */
  test(input: {
    concept?: string;
    docs?: string;
    root?: string;
    changes?: ConceptChange[];
    from?: string;
    test?: string;
    n: number;
    by?: string;
    budgetJob?: string;
    /** Start nothing: answer what the test would cost and take (`estimate`). */
    estimate?: boolean;
  }): Promise<{ ok: true; test: string; batch: Batch; estimate: TestEstimate; started: boolean } | Fail>;
  /** Whether a batch of the test is still running: its pairs are not all judged yet. */
  running(test: string): boolean;
  /** Apply a test's other side onto main. For a multi-Concept test: the
   *  graph's Concepts change in one transaction (all or none); a Concept from
   *  git becomes a proposal into its checkout, made first — and the whole
   *  call is refused before any write when one has no writable checkout. */
  use(input: { test: string; by?: string; proposer?: Proposal["by"] }): Promise<{ ok: true; landed?: true; proposed?: ProposedCheckout; proposals?: ProposedCheckout[]; pullRequest?: OwnPagesChange } | Fail>;
  /** A trial run's message, reply, and retained artifact files (if any); null when the run was no trial. */
  sample(input: { workflow: string; run: string }): Promise<{ status: string; input: unknown; output?: unknown; error?: string; files?: string[] } | null>;
  /** The claims and cases a seeded Concept's file carries, recorded, so the Concept's checks match its file: a sentence
   *  the file no longer carries is retired, when `speaker` wrote it (never a person's or the dream's); a new one is
   *  written with the checks it names, or the standard check; cases are only added. `speaker` is strut for its own
   *  Concepts, a package's name for its. What was not recorded, a line each. */
  seed(pages: ReadonlyArray<{ name: string; claims: PageClaim[] }>, speaker: string): Promise<string[]>;
  /** Boot: the test branches a restart left, dropped. */
  sweep(): Promise<void>;
  /** Whether `job` works on evals: it read a Concept's checks, gave a claim
   *  cases, or started a trial or a test (`markEval`). Its runs' raw graph
   *  queries are off (src/runner.ts). */
  isEvalJob(job: string): boolean;
  /** `job` works on evals from now on: the knowledge doors call it on a
   *  job's first touch (src/steps/lib/knowledge/_shared.ts `noteEvalJob`),
   *  before anything it optimizes could be read around the typed reads. */
  markEval(job: string): Promise<void>;
}

/** Strut's own pages a test changed, on a server with no checkout of them:
 *  the files as they would be, for a pull request to `repository`. */
export interface OwnPagesChange {
  repository: string;
  files: Array<{ path: string; text: string | null }>;
}

/** Pure: a page strut ships (its set `strut/concepts/…`) → its file in strut's repository. */
export function ownPagePath(set: string, file: string): string | null {
  return set.startsWith("strut/concepts/") ? `src/${set.slice("strut/".length)}${file}` : null;
}

/** A page as a test's side would leave it: its docs, and its description set
 *  (an empty one is the page with none, its attribute dropped). */
function nextPageOf<P extends { docs?: string; description?: string; attributes: Record<string, unknown> }>(page: P, snap: { docs: string; description?: string }): P {
  const { description: _had, ...otherAttributes } = page.attributes ?? {};
  return {
    ...page,
    docs: snap.docs,
    ...(snap.description ? { description: snap.description, attributes: { ...page.attributes, description: snap.description } } : {}),
    ...(snap.description === "" ? { description: "", attributes: otherAttributes } : {}),
  };
}

export interface TrialsDeps {
  dataDir: string;
  /** The backend, unscoped: main is its own namespace. */
  graph: GraphBackend;
  claims: ClaimsAuthoring;
  /** The pass over a sample's run: `subjects`, what it observed that carries claims, says whether it opened the page. */
  /** `sampled`: a replay's pass, which its sampler alone asks for, after the leak check. */
  verifier: { verifyRun(key: string, runId: string, opts?: { sampled?: boolean }): Promise<{ skipped?: string; subjects?: readonly SubjectRef[] }> };
  /** A test's REPLAY end to end (src/replay.ts): a sample with a `sample` scope runs through it. */
  replay?: Replay;
  /** A test's replays judged in pairs (src/pair-judge.ts): each one recorded when it ends, each pair judged. */
  pairs?: PairJudge;
  /** Clear replays (src/replay-cleanup.ts): a batch's that no judged pair
   *  cleared, when the batch ends — one whose other side never came. */
  clearReplays?(samples: string[]): Promise<unknown>;
  /** A test spending a job's budget ended, every pair judged: wake that job (createStrut). */
  testDone?(done: TestDone): Promise<unknown>;
  /** A screenshot of an app a replay delivered, as the replay's person sees it, written into `dir`: the file's name there. */
  screenshot?(o: { app: string; actor: string; principal?: string; dir: string }): Promise<string | undefined>;
  /** A past job as a case (src/job-case.ts): `setCases { fromJob }`. */
  caseFromJob?(job: string): Promise<Case | { error: string }>;
  /** `getRunEvents`: a replay's log, for the leak check (src/sample.ts). */
  store: Pick<RunStore, "getRunSummary"> & Partial<Pick<RunStore, "getRunEvents">>;
  branches?: BranchesCapability;
  sources?: ConceptSources;
  history?: { touch(t: { cause: string; actor?: string }): void };
  /** Whether a workflow of that name is published here. */
  hasWorkflow(name: string): Promise<boolean>;
  /** Optional validator for `TestCase.params` against a workflow's grants (`grantWidenedBy`). Returns refusal message or null. */
  validateParams?(workflow: string, params: Record<string, unknown>): Promise<string | null>;
  /** The budget of a job (src/jobs.ts `budgetUsd`), read: budget left
   *  raises `CASES_MAX` and `TRIAL_N_MAX` to `BUDGETED_MAX`, and a batch on
   *  it starts no sample once it is spent. A job with none, or one that
   *  cannot be read, is held to the caps. */
  budget?(job: string): Promise<JobBudget | undefined>;
  /** Run a workflow to its end, as a trial; `job`: as that job's turn;
   *  `budgetJob`: spending that job's budget; `params`: param overrides. */
  run(workflow: string, input: unknown, o: { actor?: string; branch?: string; trial: RunTrial; job?: string; budgetJob?: string; params?: Record<string, unknown> }): Promise<RunResult>;
  /** A case whose workflow is one of `workflows` IS a job: each sample runs as a job of its own, and
   *  `close` lets the job go once the sample is judged (what it held, its directory, its record). */
  jobs?: { workflows: readonly string[]; close(id: string): Promise<void> };
  /** Per-run artifacts storage where trial job deliverables are retained before `jobs.close`.
   *  Defaults to `<dataDir>/artifacts`. */
  artifacts?: Pick<ArtifactsCapability, "dir" | "list">;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** A case in a line, for the node's name: its one string, else its input as JSON. */
const labelOf = (c: Case): string => {
  const strings = Object.values(c.input).filter((v): v is string => typeof v === "string" && !!v.trim());
  const line = (strings.length === 1 ? strings[0]! : JSON.stringify(c.input)).replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

/** A case's node id: a case made from a past job is that job's. */
const caseIdOf = (c: Case): string => testCaseId(c.workflow, c.input, c.params, c.source?.job);

/** Pure: an evidence row as a sample, or null when it is no verdict of a check. */
export function sampleOf(e: EvidenceRow): (Sample & { version?: string; treeVersion?: string; branch?: string }) | null {
  if (e.evidence_status !== "collected" || typeof e.strength !== "number" || !e.check_id || !e.source?.run_id) return null;
  const c = e.source.context ?? {};
  return {
    run: e.source.run_id,
    ...(e.source.run_key ? { workflow: e.source.run_key } : {}),
    supports: e.strength > 0,
    ...(e.content ? { content: e.content } : {}),
    ...(typeof e.observed_at === "number" ? { at: e.observed_at } : {}),
    ...(typeof c.case === "string" && c.case ? { case: c.case } : {}),
    ...(c.trial === true ? { trial: true as const } : {}),
    ...(typeof c.version === "string" ? { version: c.version } : {}),
    ...(typeof c.treeVersion === "string" ? { treeVersion: c.treeVersion } : {}),
    ...(typeof c.branch === "string" && c.branch ? { branch: c.branch } : {}),
  };
}

const isMultiTest = (rec: Pick<TestRecord, "root" | "changes">): boolean => Boolean(rec.root || rec.changes?.length);

/** Pure: what a batch left with no verdict, in a line: `missing` of `total`
 *  samples, `unopened` of them because their run never opened the page, the
 *  rest for `why` (the first error) or, with none, the judge gave none. */
export function unjudgedLine(o: { total: number; missing: number; unopened: number; why?: string }): string {
  const why = o.why && o.why.length > 300 ? `${o.why.slice(0, 300)}…` : o.why;
  const rest = o.missing - o.unopened;
  const parts = [
    ...(o.unopened ? [`${o.unopened === o.missing ? "their runs" : `${o.unopened} of them`} never opened the concept`] : []),
    ...(rest > 0 ? [why ? `${rest === o.missing ? "" : `${rest} more: `}${why}` : `the judge gave none${rest === o.missing ? "" : ` for ${rest}`}`] : []),
  ];
  return `${o.missing} of ${o.total} samples have no verdict: ${parts.join("; ")}`;
}

/** Pure: a single-Concept test as the Concept reads it now (`version`: the Concept's). */
export function orient(rec: Pick<TestRecord, "sides">, version: string): { page: 0 | 1; live: boolean } {
  if (rec.sides[1].version === version) return { page: 1, live: true };
  return { page: 0, live: rec.sides[0].version === version };
}

/** Pure: single- or multi-Concept test orientation against current `(version, treeVersion)`. */
function orientTest(rec: TestRecord, version: string, treeVersion: string | null): { page: 0 | 1; live: boolean } {
  if (!isMultiTest(rec)) return orient(rec, version);
  if (treeVersion && rec.sides[1].treeVersion === treeVersion) return { page: 1, live: true };
  if (treeVersion && rec.sides[0].treeVersion === treeVersion) return { page: 0, live: true };
  // A chained `from:` test remains live while main's tree has not drifted since the climb began.
  if (rec.from && treeVersion && rec.originTreeVersion && rec.originTreeVersion === treeVersion) return { page: 0, live: true };
  return { page: 0, live: false };
}

/** At most `n` at once, in the order asked. */
function pool(n: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((go) => waiting.push(go));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

/** Byte cap for trial artifact retention (`STRUT_TRIAL_ARTIFACTS_MAX_BYTES`, default 50 MB). */
export function trialArtifactsMaxBytes(env: Record<string, string | undefined> = bootEnv()): number {
  const raw = env["STRUT_TRIAL_ARTIFACTS_MAX_BYTES"];
  if (raw === undefined || raw === "") return DEFAULT_TRIAL_ARTIFACTS_MAX_BYTES;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_TRIAL_ARTIFACTS_MAX_BYTES;
}

/** Extract relative deliverable paths (`path`, `render`) from a run's output artifacts list. */
function declaredArtifactPaths(output: unknown): string[] {
  const o = output && typeof output === "object" ? (output as Record<string, unknown>) : undefined;
  const list = Array.isArray(o?.["artifacts"])
    ? o!["artifacts"]
    : Array.isArray((o?.["object"] as Record<string, unknown> | undefined)?.["artifacts"])
      ? (o!["object"] as Record<string, unknown>)["artifacts"]
      : undefined;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const isWalkthrough = rec["kind"] === "walkthrough";
    for (const k of ["path", "render"] as const) {
      const p = rec[k];
      if (typeof p !== "string") continue;
      const trimmed = p.trim();
      if (!trimmed || trimmed.startsWith("/") || /^[a-zA-Z]+:\/\//.test(trimmed)) continue;
      out.push(trimmed);
      if (isWalkthrough && k === "path") {
        const parent = dirname(trimmed);
        if (parent && parent !== ".") out.push(parent);
      }
    }
  }
  return out;
}

async function collectJobFiles(
  srcRoot: string,
  realSrcRoot: string,
  relBase: string,
  repoDirs: ReadonlySet<string>,
): Promise<Array<{ rel: string; abs: string; size: number }>> {
  let safeBase: string;
  try {
    safeBase = pathInside(srcRoot, relBase);
  } catch {
    return [];
  }
  if (safeBase === realSrcRoot) return [];
  // Reject symlinks directly at the named path too (never copy links or escape srcRoot).
  const rawAbs = resolve(srcRoot, relBase);
  const rawStat = await lstat(rawAbs).catch(() => null);
  if (!rawStat || rawStat.isSymbolicLink()) return [];
  const st = await lstat(safeBase).catch(() => null);
  if (!st || st.isSymbolicLink()) return [];

  const relOf = (p: string) => relative(realSrcRoot, p).split(sep).join("/");
  const out: Array<{ rel: string; abs: string; size: number }> = [];
  if (st.isFile()) {
    const rel = relOf(safeBase);
    const top = rel.split("/")[0] ?? "";
    if (!rel || top === ".git" || repoDirs.has(top)) return [];
    out.push({ rel, abs: safeBase, size: st.size });
    return out;
  }
  if (!st.isDirectory()) return [];

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === ".git" || e.isSymbolicLink()) continue;
      const full = join(dir, e.name);
      const rel = relOf(full);
      const top = rel.split("/")[0] ?? "";
      if (!rel || top === ".git" || repoDirs.has(top)) continue;
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.isFile()) {
        const fst = await lstat(full).catch(() => null);
        if (fst && fst.isFile() && !fst.isSymbolicLink()) out.push({ rel, abs: full, size: fst.size });
      }
    }
  };
  await walk(safeBase);
  return out;
}

/**
 * Copy retained deliverables (`_extracted/`, declared artifact paths, and `output/`)
 * from a temporary trial sample job directory into the run's standard `artifacts.dir(runId)`
 * before `jobs.close(job)` deletes the job directory and releases holds (Contract §4).
 * Enforces `STRUT_TRIAL_ARTIFACTS_MAX_BYTES` (default 50 MB), skips symlinks and git repos.
 */
export async function retainTrialArtifacts(
  dataDir: string,
  job: string,
  runId: string,
  output: unknown,
  artifacts: Pick<ArtifactsCapability, "dir">,
  env?: Record<string, string | undefined>,
  /** Fewer bytes than the cap: what is left of a batch's (`sampleRun`). */
  room?: number,
): Promise<{ files: number; bytes: number; skipped: number }> {
  const maxBytes = Math.min(trialArtifactsMaxBytes(env ?? bootEnv()), room ?? Infinity);
  if (maxBytes <= 0) return { files: 0, bytes: 0, skipped: 0 };
  const srcRoot = jobRoot(dataDir, job);
  if (!existsSync(srcRoot)) return { files: 0, bytes: 0, skipped: 0 };
  let realSrcRoot: string;
  try {
    realSrcRoot = await realpath(srcRoot);
  } catch {
    return { files: 0, bytes: 0, skipped: 0 };
  }
  const rec = await readJobRecord(srcRoot).catch(() => null);
  const repoDirs = new Set(Object.keys(rec?.repos ?? {}));

  // Priority order: compact `_extracted/` text first, then declared artifact paths, then `output/`.
  const targets = ["_extracted", ...declaredArtifactPaths(output), "output"];
  const seen = new Set<string>();
  const candidates: Array<{ rel: string; abs: string; size: number }> = [];
  for (const target of targets) {
    for (const file of await collectJobFiles(srcRoot, realSrcRoot, target, repoDirs)) {
      if (seen.has(file.rel)) continue;
      seen.add(file.rel);
      candidates.push(file);
    }
  }
  if (!candidates.length) return { files: 0, bytes: 0, skipped: 0 };

  let destRoot: string | undefined;
  let files = 0;
  let bytes = 0;
  let skipped = 0;
  for (const c of candidates) {
    if (bytes + c.size > maxBytes) {
      skipped++;
      continue;
    }
    destRoot ??= await artifacts.dir(runId);
    let dest: string;
    try {
      dest = pathInside(destRoot, c.rel);
    } catch {
      skipped++;
      continue;
    }
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(c.abs, dest);
    files++;
    bytes += c.size;
  }
  if (skipped > 0) {
    console.warn(`[trials] ${job}/${runId}: skipped ${skipped} deliverable file(s) exceeding STRUT_TRIAL_ARTIFACTS_MAX_BYTES (${maxBytes} bytes)`);
  }
  return { files, bytes, skipped };
}

export function createTrials(deps: TrialsDeps): TrialsCapability {
  const { graph, claims } = deps;
  const reader = claims.reader;
  const testsDir = join(deps.dataDir, "trials", "tests");
  const artifactsCap: Pick<ArtifactsCapability, "dir" | "list"> = deps.artifacts ?? fileArtifactsCapability(join(deps.dataDir, "artifacts"));
  const env = () => deps.env ?? bootEnv();
  const limit = pool(CONCURRENCY);
  const batches = new Map<string, Batch>();
  const newId = () => `t${randomBytes(5).toString("hex")}`;
  const branchOf = (test: string) => `${TEST_BRANCH}${test}`;
  const baseBranchOf = (test: string) => `${TEST_BRANCH}${test}-base`;

  const readJson = async <T>(path: string): Promise<T | null> => {
    try {
      return JSON.parse(await readFile(path, "utf-8")) as T;
    } catch {
      return null;
    }
  };
  const writeJson = async (dir: string, file: string, value: unknown) => {
    await mkdir(dir, { recursive: true });
    const path = join(dir, file);
    await writeFile(`${path}.tmp`, JSON.stringify(value, null, 2) + "\n", "utf-8");
    await rename(`${path}.tmp`, path);
  };
  /** A test id is a file name here: only what `newId` makes. */
  const fileOf = (id: string) => (/^[A-Za-z0-9_-]{1,80}$/.test(id) ? `${id}.json` : null);

  /** The cases a claim is tested by, first written first, with their `TESTS` edges. */
  const linkedTo = (claim: string) => reader.testCasesFor(claim, { includeSealed: true });
  const casesOf = async (claim: string): Promise<TestCase[]> =>
    (await linkedTo(claim)).map(({ id, workflow, input, params, source }) => ({ id, workflow, input, ...(params ? { params } : {}), ...(source ? { source } : {}) }));
  /** Each case written (in the default namespace; the same one again is the node it was)
   *  and linked to the claim; none unlinked. */
  const link = async (claim: string, cases: readonly Case[]) => {
    const row = await reader.getClaim(claim, { includeSealed: true });
    if (!row) throw new Error(`no claim "${claim}"`);
    const have = new Set((await linkedTo(claim)).map((t) => t.id));
    const added = cases.filter((c) => !have.has(caseIdOf(c)));
    if (!added.length) return;
    const written = await graph.nodes.writeMany(
      added.map((c) => {
        const p = canonicalParams(c.params);
        return {
          type: TESTCASE_TYPE,
          data: {
            id: caseIdOf(c),
            name: labelOf(c),
            case_workflow: c.workflow,
            case_input: JSON.stringify(c.input),
            ...(p ? { case_params: p } : {}),
            ...(c.source ? { case_source: JSON.stringify(c.source) } : {}),
          },
        };
      }),
      "create",
    );
    const edgeNs = row.sealed ? { namespace: SEALED_CLAIMS_NAMESPACE } : {};
    await graph.edges.writeMany(written.map((w) => ({ edge: CLAIM_EDGES.TESTS, source_ref_id: w.ref_id, target_ref_id: row.ref_id, ...edgeNs })));
  };
  /** The claims a case tests, the one asked for among them (including sealed claims). */
  const claimsOfCase = async (id: string, claim?: string): Promise<string[]> => {
    const all = await reader.claimsOfTestCase(id, { includeSealed: true });
    return claim && !all.includes(claim) ? [...all, claim] : all;
  };

  const readTest = async (id: string): Promise<TestRecord | null> => {
    const file = fileOf(id);
    const rec = file ? await readJson<TestRecord>(join(testsDir, file)) : null;
    return rec && rec.id === id && Array.isArray(rec.sides) && rec.sides.length === 2 ? rec : null;
  };
  const testsOf = async (concept: string): Promise<TestRecord[]> => {
    let files: string[];
    try {
      files = (await readdir(testsDir)).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    const all = await Promise.all(files.map((f) => readTest(f.slice(0, -5))));
    return all.filter((t): t is TestRecord => t !== null && (t.concept === concept || t.root === concept)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  };

  /** One Concept in namespace `ns`, or null when missing/deleted. */
  const conceptIn = async (ns: string, name: string): Promise<{ ref_id: string; name: string; description: string; docs: string } | null> => {
    const d = graph.dialect;
    const [node] = await graph.query(
      `MATCH ${d.node("p", CONCEPT, { namespace: "$ns", name: "$name" })} WHERE ${d.live("p")}
       RETURN p.ref_id AS ref_id, p.name AS name, p.description AS description, p.docs AS docs LIMIT 1`,
      { ns, name },
    );
    if (!node || typeof node["ref_id"] !== "string") return null;
    return { ref_id: node["ref_id"], name: str(node["name"]), description: str(node["description"]), docs: str(node["docs"]) };
  };

  /** All live Concept names in the subtree rooted at `rootName` on main (root + `PARENT_OF` descendants). */
  const treeNamesOf = async (rootName: string): Promise<string[]> => {
    const d = graph.dialect;
    const top = await conceptIn(graph.namespace, rootName);
    if (!top) return [];
    const out: string[] = [rootName];
    const seen = new Set<string>([top.ref_id]);
    for (let level = [top.ref_id]; level.length; ) {
      const rows = await graph.query(
        `MATCH ${d.node("p", CONCEPT)}-[r:\`${PARENT_OF}\`]->${d.node("c", CONCEPT, { namespace: "$ns" })}
         WHERE p.ref_id IN $refs AND ${d.edgeLive("r")} AND ${d.live("c")}
         RETURN c.ref_id AS ref, c.name AS name`,
        { ns: graph.namespace, refs: level },
      );
      const next: string[] = [];
      for (const r of rows) {
        const ref = typeof r["ref"] === "string" ? (r["ref"] as string) : "";
        if (!ref || seen.has(ref)) continue;
        seen.add(ref);
        out.push(str(r["name"]));
        next.push(ref);
      }
      level = next;
    }
    return out;
  };

  /** Walk upward along live `PARENT_OF` edges on main to find a Concept's tree root. */
  const rootAncestorOf = async (name: string): Promise<string | null> => {
    const d = graph.dialect;
    let cur = await conceptIn(graph.namespace, name);
    if (!cur) return null;
    const seen = new Set<string>([cur.ref_id]);
    for (;;) {
      const parents = await graph.query(
        `MATCH ${d.node("p", CONCEPT, { namespace: "$ns" })}-[r:\`${PARENT_OF}\`]->${d.node("c", CONCEPT, { ref_id: "$ref" })}
         WHERE ${d.edgeLive("r")} AND ${d.live("p")}
         RETURN p.ref_id AS ref_id, p.name AS name`,
        { ns: graph.namespace, ref: cur.ref_id },
      );
      const next = parents
        .map((r) => ({ ref_id: str(r["ref_id"]), name: str(r["name"]) }))
        .filter((p) => p.ref_id && p.name && !seen.has(p.ref_id))
        .sort((a, b) => a.name.localeCompare(b.name))[0];
      if (!next) return cur.name;
      seen.add(next.ref_id);
      cur = { ref_id: next.ref_id, name: next.name, description: "", docs: "" };
    }
  };

  /** The live Concepts directly under `ref` in `ns`, by name. */
  const childNamesOf = async (ns: string, ref: string): Promise<string[]> => {
    const d = graph.dialect;
    const rows = await graph.query(
      `MATCH ${d.node("p", CONCEPT, { ref_id: "$ref" })}-[r:\`${PARENT_OF}\`]->${d.node("c", CONCEPT, { namespace: "$ns" })}
       WHERE ${d.edgeLive("r")} AND ${d.live("c")}
       RETURN c.name AS name`,
      { ref, ns },
    );
    return rows.map((r) => str(r["name"])).filter(Boolean).sort();
  };

  /** The Concept `ref` is under in `ns` (the first by name, as `rootAncestorOf` walks); undefined at a root. */
  const parentNameOf = async (ns: string, ref: string): Promise<string | undefined> => {
    const d = graph.dialect;
    const rows = await graph.query(
      `MATCH ${d.node("p", CONCEPT, { namespace: "$ns" })}-[r:\`${PARENT_OF}\`]->${d.node("c", CONCEPT, { ref_id: "$ref" })}
       WHERE ${d.edgeLive("r")} AND ${d.live("p")}
       RETURN p.name AS name`,
      { ns, ref },
    );
    return rows.map((r) => str(r["name"])).filter(Boolean).sort()[0];
  };

  /** Every Concept above `name` on main, along live `PARENT_OF` edges. */
  const ancestorsOf = async (name: string): Promise<Set<string>> => {
    const d = graph.dialect;
    const out = new Set<string>();
    const start = await conceptIn(graph.namespace, name);
    let level = start ? [start.ref_id] : [];
    const seen = new Set(level);
    while (level.length) {
      const rows = await graph.query(
        `MATCH ${d.node("p", CONCEPT, { namespace: "$ns" })}-[r:\`${PARENT_OF}\`]->${d.node("c", CONCEPT)}
         WHERE c.ref_id IN $refs AND ${d.edgeLive("r")} AND ${d.live("p")}
         RETURN p.ref_id AS ref, p.name AS name`,
        { refs: level, ns: graph.namespace },
      );
      const next: string[] = [];
      for (const r of rows) {
        const ref = str(r["ref"]);
        if (!ref || seen.has(ref)) continue;
        seen.add(ref);
        out.add(str(r["name"]));
        next.push(ref);
      }
      level = next;
    }
    return out;
  };

  /** What a change set would leave broken in `ns`'s tree, or null: a
   *  Concept put under one the same change removes, or one removed while a
   *  Concept under it stays (it would be under nothing). */
  const orphaned = async (ns: string, changesMap: ReadonlyMap<string, SideSnapshot>): Promise<string | null> => {
    for (const [name, snap] of changesMap) {
      if (snap?.parent && changesMap.get(snap.parent) === null) return `"${name}" is put under "${snap.parent}", which the same change removes`;
      if (snap !== null) continue;
      const here = await conceptIn(ns, name);
      if (!here) continue;
      const kept = (await childNamesOf(ns, here.ref_id)).filter((c) => changesMap.get(c) !== null);
      if (kept.length) return `removing "${name}" would leave ${kept.map((c) => `"${c}"`).join(", ")} under nothing: remove ${kept.length === 1 ? "it" : "them"} too`;
    }
    return null;
  };

  /** Apply a multi-Concept snapshot map onto a namespace (`branch-*` or
   *  main): read first, then every write — edits, additions, their
   *  `PARENT_OF` links, removals (a delete through the node writer) — in ONE
   *  transaction, so the tree takes all of it or none. */
  const applyChangesToNs = async (ns: string, changesMap: ReadonlyMap<string, SideSnapshot>) => {
    const isMain = ns === graph.namespace;
    const broken = await orphaned(ns, changesMap);
    if (broken) throw new Error(broken);
    const found = new Map<string, string | null>();
    for (const name of changesMap.keys()) found.set(name, (await conceptIn(ns, name))?.ref_id ?? null);
    const parents = new Map<string, string>();
    for (const [name, snap] of changesMap) {
      if (snap === null || found.get(name) || !snap.parent || parents.has(snap.parent)) continue;
      if (changesMap.get(snap.parent)) continue; // added with it
      const parent = (await conceptIn(ns, snap.parent))?.ref_id;
      if (!parent) throw new Error(`parent Concept "${snap.parent}" not found`);
      parents.set(snap.parent, parent);
    }
    await graph.tx(async (tx) => {
      const refs = new Map<string, string>(parents);
      const toLink: Array<{ childRef: string; parentName: string }> = [];
      for (const [name, snap] of changesMap) {
        if (snap === null) continue;
        const existing = found.get(name);
        if (existing) {
          const set: Record<string, unknown> = { docs: snap.docs };
          // An empty description is the Concept with none: removed, since the
          // writer keeps what is there when it is set to "".
          if (snap.description) set["description"] = snap.description;
          await graph.nodes.update(existing, { set, ...(snap.description === "" ? { remove: ["description"] } : {}) }, { tx });
          refs.set(name, existing);
        } else {
          const data: Record<string, unknown> = { name, docs: snap.docs };
          if (snap.description) data["description"] = snap.description;
          const [written] = await graph.nodes.writeMany([{ type: CONCEPT, data }], "upsert", { ...(isMain ? {} : { namespace: ns }), tx });
          refs.set(name, written!.ref_id);
          if (snap.parent) toLink.push({ childRef: written!.ref_id, parentName: snap.parent });
        }
      }
      for (const { childRef, parentName } of toLink) {
        const parentRef = refs.get(parentName);
        if (!parentRef) throw new Error(`parent Concept "${parentName}" not found`);
        await graph.edges.write({ edge: PARENT_OF, source_ref_id: parentRef, target_ref_id: childRef, ...(isMain ? {} : { namespace: ns }) }, tx);
      }
      for (const [name, snap] of changesMap) {
        const existing = found.get(name);
        if (snap === null && existing) await graph.nodes.deleteNode(existing, { namespace: ns, tx });
      }
    });
  };

  /** Main's Concept, whole: what a version is made of. */
  const pageOf = async (name: string) => {
    const d = graph.dialect;
    const [node] = await graph.query(
      `MATCH ${d.node("p", CONCEPT, { namespace: "$ns", name: "$name" })} WHERE ${d.live("p")}
       RETURN p.ref_id AS ref_id, p.name AS name, p.description AS description, p.docs AS docs LIMIT 1`,
      { ns: graph.namespace, name },
    );
    if (!node || typeof node["ref_id"] !== "string") return null;
    const children = await graph.query(
      `MATCH ${d.node("p", CONCEPT, { ref_id: "$ref" })}-[r:\`${PARENT_OF}\`]->${d.node("c", CONCEPT)}
       WHERE ${d.edgeLive("r")} AND ${d.live("c")} RETURN c.name AS name, c.description AS description`,
      { ref: node["ref_id"] },
    );
    const page = {
      name: str(node["name"]),
      description: str(node["description"]),
      docs: str(node["docs"]),
      children: children.map((c) => ({ name: str(c["name"]), description: str(c["description"]) })),
    };
    return { ref_id: node["ref_id"], ...page, version: conceptVersionOf(page), versionWith: (docs: string) => conceptVersionOf({ ...page, docs }) };
  };

  /** The Concept a claim is about, or null. */
  const conceptOf = async (claim: string): Promise<string | null> => {
    const about = (await reader.subjectsOf(claim, { includeSealed: true })).map((s) => s.subject).find((s): s is { kind: "concept"; name: string } => s.kind === "concept");
    return about?.name ?? null;
  };

  const claimsOn = async (concept: string, opts: { includeSealed?: boolean; scope?: ConceptVersionScope } = {}) => {
    const listed = await claims.listClaims({ kind: "concept", name: concept }, opts);
    return "ok" in listed ? listed.claims : [];
  };

  /** A claim's verdicts keyed by the version (or `treeVersion` when `scope === "tree"`)
   *  they judged: main's works, and the works of this Concept's own tests. */
  const verdictsOf = async (
    claim: string,
    concept: string,
    branches: ReadonlySet<string>,
    opts: { includeSealed?: boolean; scope?: ConceptVersionScope } = {},
  ): Promise<Map<string, Sample[]>> => {
    const out = new Map<string, Sample[]>();
    const useTree = opts.scope === "tree";
    for (const e of await reader.evidenceFor(claim, { kind: "concept", name: concept }, opts)) {
      const s = sampleOf(e);
      const key = useTree ? s?.treeVersion : s?.version;
      if (!s || !key || (s.branch && !branches.has(s.branch))) continue;
      const { version: _v, treeVersion: _tv, branch: _b, ...sample } = s;
      out.set(key, [...(out.get(key) ?? []), sample]);
    }
    for (const list of out.values()) list.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.run.localeCompare(b.run));
    return out;
  };

  /** Is `job`'s budget on file with something left (read, never assumed): what raises the caps. */
  const budgeted = async (job: string | undefined): Promise<boolean> => !!job && ((await deps.budget?.(job).catch(() => undefined))?.leftUsd ?? 0) > 0;
  /** Why nothing more starts under `job`: its budget is on file and spent
   *  (`budgetSpentMessage`, the runner's own refusal). None on file, or
   *  unreadable: undefined, as the runner reads it. */
  const spentOut = async (job: string): Promise<string | undefined> => {
    const b = await deps.budget?.(job).catch(() => undefined);
    return b && b.leftUsd <= 0 ? budgetSpentMessage(job, b) : undefined;
  };

  const validCases = async (cases: Case[], budgetJob?: string): Promise<string | null> => {
    if (cases.length > CASES_MAX && !(cases.length <= BUDGETED_MAX && (await budgeted(budgetJob)))) {
      return `a claim keeps at most ${CASES_MAX} cases (${BUDGETED_MAX} on a job with budget left)`;
    }
    for (const c of cases) {
      if (!(await deps.hasWorkflow(c.workflow))) return `no workflow "${c.workflow}" here: a case is a workflow and one input to it`;
      if (c.params && Object.keys(c.params).length && deps.validateParams) {
        const widened = await deps.validateParams(c.workflow, c.params);
        if (widened) return `params may not widen what the workflow "${c.workflow}" allows — more tools, or fewer approvals: ${widened}`;
      }
    }
    return null;
  };

  const nOf = async (n: number, budgetJob?: string): Promise<number | null> =>
    Number.isInteger(n) && n >= 1 && (n <= TRIAL_N_MAX || (n <= BUDGETED_MAX && (await budgeted(budgetJob)))) ? n : null;

  /** The cases of a claim one call runs: its first `CASES_MAX`, or
   *  `BUDGETED_MAX` on a job with budget left. A claim a budgeted job gave
   *  more cases keeps them, and a call with no budget runs the first 20. */
  const casesRun = async (budgetJob?: string) => {
    const cap = (await budgeted(budgetJob)) ? BUDGETED_MAX : CASES_MAX;
    return async (claim: string) => (await casesOf(claim)).slice(0, cap);
  };

  /** Who started each batch: whose run each sample is. Never on what a page is shown. */
  const actors = new Map<string, string>();
  /** The job whose budget each batch's samples spend: the asking run's (`trial`'s `budgetJob`). */
  const budgets = new Map<string, string>();
  /** Each batch's samples as they ran: the claims judging it, the run and its case, to see which
   *  were judged; `opened` whether the run's work opened the page, when its verify pass could say. */
  const ran = new Map<string, Array<{ claims: string[]; run: string; case: string; opened?: boolean }>>();
  /** What the last batch on a page left unjudged, in a line, and the runs of each case that
   *  never opened the page (`ChecksView.problem`, `unopened`). */
  const problems = new Map<string, { line: string; unopened?: Record<string, number> }>();
  /** The deliverables' bytes each batch's samples kept (`sampleRun`). */
  const retained = new Map<string, number>();
  /** Each batch's replays: what is cleared at its end that a judged pair did not clear. */
  const replays = new Map<string, Set<string>>();

  /** Where a replay's app screenshots are kept: beside its notes, until the test is cleared. */
  const shotsDir = (sample: string) => join(deps.dataDir, "trials", "shots", encodeURIComponent(sample));
  /** A screenshot of each app a replay delivered, by app name; one that cannot be taken is left out. */
  const shotsOf = async (artifacts: ReadonlyArray<{ kind?: string; app?: string }>, actor: string, sample: string): Promise<Record<string, string>> => {
    const apps = [...new Set(artifacts.filter((a) => a.kind === "app" && a.app).map((a) => a.app!))];
    const out: Record<string, string> = {};
    if (!apps.length || !deps.screenshot) return out;
    const dir = shotsDir(sample);
    for (const app of apps) {
      const file = await deps.screenshot({ app, actor, dir }).catch((err) => {
        console.warn(`[trials] ${sample}: no screenshot of the app ${app}: ${errorText(err)}`);
        return undefined;
      });
      if (file) out[app] = file;
    }
    return out;
  };

  /** One sample: the case run as a trial (a job's case as a job of its own), judged,
   *  deliverables retained into `artifacts/<runId>/`, then its job closed. */
  const sampleRun = async (batch: Batch, s: Sampled) => {
    // A batch on a job's budget starts nothing once that budget is spent:
    // the runner would refuse each sample, and still leave a run of it.
    const budgetJob = budgets.get(batch.id);
    const spent = budgetJob ? await spentOut(budgetJob) : undefined;
    if (spent) {
      if (!batch.errors.includes(spent)) batch.errors.push(spent);
      batch.done++;
      return;
    }
    const job = deps.jobs?.workflows.includes(s.c.workflow) ? `trial-${batch.id}-${randomBytes(4).toString("hex")}` : undefined;
    let runId: string | undefined;
    let output: unknown;
    try {
      // The run's log names the open claims alone: what the solver can read
      // never says which sealed claims judge it (the verifier finds those
      // from the case, src/verify.ts `trialClaimsOf`).
      const open = new Set(await reader.claimsOfTestCase(s.c.id));
      const trial = { case: s.c.id, claims: s.claims.filter((id) => open.has(id)), ...(s.root ? { root: s.root } : {}) };
      // A case made from a past job is a REPLAY of its first message: its
      // clean room is cut where that message arrived, its marks are what the
      // leak check looks for, and its person is made by the replay. Never
      // the original's deliverables: they are the person's to see alone.
      const scope: SampleScope | undefined =
        s.sample ??
        (s.c.source
          ? {
              test: batch.test ?? batch.id,
              sample: `trial-${batch.id}-${randomBytes(4).toString("hex")}`,
              side: s.side ?? "base",
              person: "",
              cut: s.c.source.cut,
              source: { job: s.c.source.job, marks: s.c.source.marks },
            }
          : undefined);
      const attachments = s.c.source?.attachments;
      // A REPLAY of a past request runs as a whole work, as its own person
      // (src/replay.ts): its output is its deliverable, its leak check reads
      // every run of the work.
      // A test's replay (judged in pairs) is cleared once judged; one left unpaired, at the batch's end.
      if (scope && deps.replay && batch.test && deps.pairs) replays.get(batch.id)?.add(scope.sample);
      const replayed =
        scope && deps.replay
          ? await deps.replay({
              workflow: s.c.workflow,
              input: s.c.input,
              trial: { ...trial, sample: scope },
              ...(attachments?.length ? { attachments } : {}),
              ...(s.branch ? { branch: s.branch } : {}),
              ...(actors.get(batch.id) ? { by: actors.get(batch.id)! } : {}),
              ...(budgetJob ? { budgetJob } : {}),
              ...(s.c.params ? { params: s.c.params } : {}),
            })
          : undefined;
      const res: RunResult = replayed
        ? { runId: replayed.runId, status: replayed.status, output: replayed.deliverable, ...(replayed.error ? { error: { message: replayed.error } } : {}) }
        : await deps.run(s.c.workflow, s.c.input, {
            ...(actors.get(batch.id) ? { actor: actors.get(batch.id)! } : {}),
            ...(s.branch ? { branch: s.branch } : {}),
            trial: { ...trial, ...(scope ? { sample: scope } : {}) },
            ...(s.c.params ? { params: s.c.params } : {}),
            ...(job ? { job } : {}),
            ...(budgetJob ? { budgetJob } : {}),
          });
      runId = res.runId;
      output = res.output;
      // A test's replay is judged against the other side's: its apps are
      // looked at now, before anything clears them, and what it spent is read.
      const pairing = replayed && scope && batch.test && deps.pairs ? { test: batch.test, scope, replayed } : undefined;
      const shots = pairing ? await shotsOf(pairing.replayed.deliverable.artifacts, pairing.replayed.person, scope!.sample) : {};
      const record = pairing
        ? async (contaminated: boolean) => {
            const spent = await spentOf(deps.store, pairing.replayed.runs);
            const job = pairing.replayed.deliverable.job;
            await deps.pairs!.record({
              test: pairing.test,
              case: s.c.id,
              side: pairing.scope.side,
              request: requestText(s.c.input),
              run: pairing.replayed.runId,
              sample: pairing.scope.sample,
              deliverable: pairing.replayed.deliverable,
              dirs: { ...(job ? { job: jobRoot(deps.dataDir, job) } : {}), ...(Object.keys(shots).length ? { shots: shotsDir(scope!.sample) } : {}) },
              shots,
              ...spent,
              ...(contaminated ? { contaminated: true } : {}),
              ...(budgetJob ? { budgetJob } : {}),
              ...(actors.get(batch.id) ? { principal: actors.get(batch.id)! } : {}),
            });
          }
        : undefined;
      if (res.status !== "success") batch.errors.push(res.error?.message ?? `the run ended ${res.status}`);
      if (replayed && !replayed.done) batch.errors.push(`run ${res.runId}: its work was still going when the replay gave up on it`);
      const sample: { claims: string[]; run: string; case: string; opened?: boolean } = { claims: s.claims, run: res.runId, case: s.c.id };
      ran.get(batch.id)?.push(sample);
      // A replay that named the original job is contaminated: no verdict.
      const marks = scope?.source?.marks ?? [];
      const leaked = replayed ? replayed.leaks : marks.length && deps.store.getRunEvents ? leaksIn(await deps.store.getRunEvents(s.c.workflow, res.runId), marks) : [];
      if (leaked.length) {
        batch.errors.push(`contaminated: run ${res.runId} named the original job (${leaked.slice(0, 3).join(", ")})`);
        await record?.(true);
        return;
      }
      const pass = await deps.verifier.verifyRun(s.c.workflow, res.runId, scope ? { sampled: true } : undefined);
      // Through the same door, after the leak check: the pair this replay completes is judged.
      await record?.(false);
      // A run that ended well and whose pass observed no such page never opened it: nothing judged it on the page.
      if (res.status === "success" && !pass.skipped && pass.subjects) sample.opened = pass.subjects.some((x) => x.kind === "concept" && x.name === batch.concept);
    } catch (err) {
      batch.errors.push(errorText(err));
    } finally {
      // Retain deliverables into artifacts/<runId>/ BEFORE closing the temporary job
      // so pods/holds release immediately while regrading and inspection still read them.
      if (job && runId) {
        // A batch keeps at most TRIAL_N_MAX samples' worth, however many it
        // runs (a budget lifts n): each sample reserves its cap from what is left.
        const perSample = trialArtifactsMaxBytes(env());
        const used = retained.get(batch.id) ?? 0;
        const room = Math.max(0, Math.min(perSample, perSample * TRIAL_N_MAX - used));
        retained.set(batch.id, used + room);
        const kept = await retainTrialArtifacts(deps.dataDir, job, runId, output, artifactsCap, env(), room).catch((err) => {
          console.warn(`[trials] ${batch.id}: retaining deliverables for ${job}/${runId} failed: ${errorText(err)}`);
          return { bytes: 0 };
        });
        retained.set(batch.id, (retained.get(batch.id) ?? 0) - room + kept.bytes);
      }
      // A job that will not close (a hold that will not let go) is kept, and the idle sweep tries again.
      if (job) await deps.jobs!.close(job).catch((err) => console.warn(`[trials] ${batch.id}: the sample's job ${job} was not closed: ${errorText(err)}`));
      batch.done++;
    }
  };
  /** Start a batch's samples; `after` runs when the last one is judged. */
  /** The jobs that work on evals: one that read a Concept's checks, gave a
   *  claim cases, or started a trial or a test — whether or not sealed claims
   *  judge it, so the refusal says nothing of what is sealed. Their runs read
   *  the graph with raw queries off (src/runner.ts `bindTrial`): what they
   *  optimize never reads the rubric that grades it. On disk beside the
   *  tests; read once, at boot. */
  const evalJobsFile = join(deps.dataDir, "trials", "eval-jobs.json");
  const evalJobs = new Set<string>(
    (() => {
      try {
        const v = JSON.parse(readFileSync(evalJobsFile, "utf8")) as unknown;
        return Array.isArray(v) ? v.filter((j): j is string => typeof j === "string") : [];
      } catch {
        return [];
      }
    })(),
  );
  const markEval = async (job: string | undefined) => {
    if (!job || evalJobs.has(job)) return;
    evalJobs.add(job);
    await writeJson(join(deps.dataDir, "trials"), "eval-jobs.json", [...evalJobs]);
  };

  /** A test's samples, estimated (`estimateTest`): a case made from a past job at its original's cost and time. */
  const estimateOf = (samples: Sampled[]) =>
    estimateTest(
      samples.map((s) => ({
        case: s.c.id,
        request: requestText(s.c.input),
        ...(s.side ? { side: s.side } : {}),
        ...(typeof s.c.source?.original.costUsd === "number" ? { costUsd: s.c.source.original.costUsd } : {}),
        ...(typeof s.c.source?.original.ms === "number" ? { ms: s.c.source.original.ms } : {}),
        paired: !!s.c.source && !!deps.replay && !!deps.pairs,
      })),
    );

  /** A test's batch: estimated, then started unless only the estimate was asked
   *  (`after` then runs at once: the branches go). */
  const launchTest = async (rec: { id: string }, batch: Batch, input: { by?: string; budgetJob?: string; estimate?: boolean }, samples: Sampled[], after: () => Promise<void>) => {
    const estimate = estimateOf(samples);
    if (input.estimate) {
      await after();
      return { ok: true as const, test: rec.id, batch: { ...batch, total: samples.length }, estimate, started: false };
    }
    await start(batch, { by: input.by, budgetJob: input.budgetJob }, samples, after);
    return { ok: true as const, test: rec.id, batch, estimate, started: true };
  };

  /** A test on a job's budget whose last pair is judged: that job is woken
   *  with the tally and what the test spent (plans/job-evals.md item 6). */
  const finished = async (batch: Batch, job: string, spentBefore: number | undefined) => {
    if (!batch.test || !deps.testDone || !deps.pairs) return;
    const tally = await deps.pairs.summary(batch.test).catch(() => null);
    const spent = (await deps.budget?.(job).catch(() => undefined))?.spentUsd;
    const costUsd = spent !== undefined && spentBefore !== undefined ? Math.max(0, Math.round((spent - spentBefore) * 100) / 100) : 0;
    await deps.testDone({
      kind: "test-done",
      test: batch.test,
      job,
      summary: { wins: tally?.wins ?? 0, losses: tally?.losses ?? 0, same: tally?.same ?? 0, ...(tally?.p !== undefined ? { p: tally.p } : {}), costUsd },
    });
  };

  const start = async (batch: Batch, from: { by?: string; budgetJob?: string }, samples: Sampled[], after?: () => Promise<void>) => {
    await markEval(from.budgetJob);
    const spentBefore = from.budgetJob ? (await deps.budget?.(from.budgetJob).catch(() => undefined))?.spentUsd : undefined;
    batch.total = samples.length;
    batches.set(batch.id, batch);
    ran.set(batch.id, []);
    replays.set(batch.id, new Set());
    problems.delete(batch.concept);
    if (from.by) actors.set(batch.id, from.by);
    if (from.budgetJob) budgets.set(batch.id, from.budgetJob);
    void Promise.all(samples.map((s) => limit(() => sampleRun(batch, s))))
      .then(() => after?.())
      .then(async () => {
        const left = [...(replays.get(batch.id) ?? [])];
        if (left.length && deps.clearReplays) await deps.clearReplays(left).catch((err) => console.warn(`[trials] ${batch.id}: its replays were not cleared: ${errorText(err)}`));
      })
      .then(() => unjudged(batch))
      .catch((err) => console.error(`[trials] ${batch.id}:`, err))
      .finally(() => {
        batches.delete(batch.id);
        actors.delete(batch.id);
        budgets.delete(batch.id);
        ran.delete(batch.id);
        replays.delete(batch.id);
        retained.delete(batch.id);
        // Once the test no longer runs, so the woken job's Use it is offered.
        if (from.budgetJob) void finished(batch, from.budgetJob, spentBefore).catch((err) => console.warn(`[trials] ${batch.id}: the asking job was not told: ${errorText(err)}`));
      });
  };

  /** A batch that ended with samples no verdict came of says so on the Concept, until the next one starts. */
  const unjudged = async (batch: Batch) => {
    const runs = ran.get(batch.id) ?? [];
    const judged = new Set<string>();
    for (const claim of new Set(runs.flatMap((r) => r.claims))) {
      for (const e of await reader.evidenceFor(claim, undefined, { includeSealed: true })) if (e.source?.run_id) judged.add(e.source.run_id);
    }
    const missing = batch.total - runs.filter((r) => judged.has(r.run)).length;
    if (!missing) return;
    const unopened: Record<string, number> = {};
    for (const r of runs) if (r.opened === false && !judged.has(r.run)) unopened[r.case] = (unopened[r.case] ?? 0) + 1;
    const never = Object.values(unopened).reduce((n, k) => n + k, 0);
    const line = unjudgedLine({ total: batch.total, missing, unopened: never, ...(batch.errors[0] ? { why: batch.errors[0] } : {}) });
    problems.set(batch.concept, { line, ...(never ? { unopened } : {}) });
    console.warn(`[trials] ${batch.concept}: ${line}`);
  };

  const dropBranch = async (name: string) => {
    if (!deps.branches || !(await deps.branches.get(name))) return;
    await deps.branches.drop(name).catch((err) => console.warn(`[trials] the branch ${name} was not dropped: ${errorText(err)}`));
  };

  const cap: TrialsCapability = {
    async checks(concept, opts = {}) {
      // Snapshot running batches before reading verdicts so a batch that finishes
      // mid-read cannot report `running: []` alongside pre-completion verdicts.
      const running = [...batches.values()].filter((b) => b.concept === concept).map((b) => ({ ...b, errors: [...b.errors] }));
      const page = await pageOf(concept);
      if (!page) return null;
      const sealed = opts.includeSealed ? { includeSealed: true } : {};
      const [tests, source, treeVersion] = await Promise.all([
        testsOf(concept),
        deps.sources?.fromGit([concept]).then((m) => m.get(concept)),
        readConceptTreeVersion(graph, page.ref_id),
      ]);
      // A page with pages under it counts by them too: its own version holds
      // only their names and descriptions, so a rewording of one would leave
      // verdicts on the old wording counted as current.
      const byTree = page.children.length > 0 && !!treeVersion;
      const list = await claimsOn(concept, { ...sealed, ...(byTree ? { scope: "tree" as const } : {}) });
      const branches = new Set(tests.flatMap((t) => [branchOf(t.id), baseBranchOf(t.id)]));
      // Verdicts by tree: a tree's test compares its sides by them, and such a page's checks count by them.
      const readTree = byTree || tests.some((t) => isMultiTest(t));
      const verdicts = new Map<string, Map<string, Sample[]>>();
      const treeVerdicts = new Map<string, Map<string, Sample[]>>();
      const cases = new Map<string, TestCase[]>();
      await Promise.all(
        list.map(async (c) => {
          const [v, k, tv] = await Promise.all([
            verdictsOf(c.id, concept, branches, sealed),
            casesOf(c.id),
            readTree ? verdictsOf(c.id, concept, branches, { ...sealed, scope: "tree" }) : Promise.resolve(new Map<string, Sample[]>()),
          ]);
          verdicts.set(c.id, v);
          cases.set(c.id, k);
          if (readTree) treeVerdicts.set(c.id, tv);
        }),
      );
      // A trial's time and cost, from its run's summary: read once a run,
      // however many claims judged it.
      const spend = new Map<string, Promise<Pick<Sample, "ms" | "cost">>>();
      const spentBy = (workflow: string, run: string) => {
        const k = `${workflow}\n${run}`;
        if (!spend.has(k)) {
          spend.set(
            k,
            deps.store.getRunSummary(workflow, run).then(
              (r) => (r ? { ...(typeof r.durationMs === "number" ? { ms: r.durationMs } : {}), cost: r.totals?.cost ?? 0 } : {}),
              () => ({}),
            ),
          );
        }
        return spend.get(k)!;
      };
      const allSamples = [
        ...[...verdicts.values()].flatMap((m) => [...m.values()].flat()),
        ...[...treeVerdicts.values()].flatMap((m) => [...m.values()].flat()),
      ].filter((s) => s.trial && s.workflow);
      await Promise.all(allSamples.map(async (s) => Object.assign(s, await spentBy(s.workflow!, s.run))));
      const problem = problems.get(concept);
      const side = (s: TestSideRecord, multi: boolean): TestSide => ({
        version: s.version,
        docs: s.docs,
        ...(s.treeVersion ? { treeVersion: s.treeVersion } : {}),
        ...(s.changes ? { changes: s.changes } : {}),
        samples: Object.fromEntries(
          list.map((c) => [
            c.id,
            multi && s.treeVersion
              ? (treeVerdicts.get(c.id)?.get(s.treeVersion) ?? [])
              : (verdicts.get(c.id)?.get(s.version) ?? []),
          ]),
        ),
      });
      return {
        concept,
        ref_id: page.ref_id,
        version: page.version,
        ...(treeVersion ? { treeVersion } : {}),
        ...(byTree ? { byTree: true as const } : {}),
        docs: page.docs,
        ...(source ? { fromGit: { set: source.set, ...(source.checkout ? { checkout: source.checkout } : {}), ...(source.why ? { why: source.why } : {}) } } : {}),
        checks: list.map((c) => ({
          ...claimOf(c),
          cases: cases.get(c.id) ?? [],
          samples: (byTree ? treeVerdicts.get(c.id)?.get(treeVersion!) : verdicts.get(c.id)?.get(page.version)) ?? [],
        })),
        tests: await Promise.all(tests.map(async (t) => {
          const multi = isMultiTest(t);
          const pairs = await deps.pairs?.view(t.id).catch(() => null);
          const o = orientTest(t, page.version, treeVersion);
          return {
            id: t.id,
            at: t.createdAt,
            ...(t.by ? { by: t.by } : {}),
            ...(t.root ? { root: t.root } : {}),
            ...(t.from ? { from: t.from } : {}),
            ...(t.changes ? { changes: t.changes } : {}),
            page: side(t.sides[o.page], multi),
            change: side(t.sides[o.page === 0 ? 1 : 0], multi),
            live: o.live,
            tried: o.page === 1 ? "page" : "change",
            ...(pairs ? { pairs } : {}),
          } satisfies TestView;
        })),
        running,
        ...(problem ? { problem: problem.line, ...(problem.unopened ? { unopened: problem.unopened } : {}) } : {}),
      };
    },

    async addCheck({ concept, text, checks: customChecks, sealed }, caller) {
      // A person's page and a sealed harness speak as themselves; any other
      // caller (a budgeted job's agent) as the AI, whose checks may reach no
      // grader and whose claims are never sealed.
      const own = sealedCaller(caller) || isAdminPage(caller);
      if (sealed && !sealedCaller(caller)) {
        return { error: "a sealed claim is written by a person (strut's admin page) or a sealed harness (a workflow `sealed: true`), never here" };
      }
      const publisher = own ? caller.package || caller.actor || "person" : "ai";
      const sentence = text?.trim() ?? "";
      if (!sentence) return { error: "text is empty: a check is ONE sentence the Concept's readers should hold to" };
      // The sentence is written into the check's config, which is a template.
      if (!customChecks?.length && sentence.includes("{{")) return { error: "a check's text may not contain {{ — write the rule in plain words" };
      if (!(await pageOf(concept))) return { error: `no Concept named "${concept}"` };
      const same = (await claimsOn(concept, sealedCaller(caller) ? { includeSealed: true } : {})).find((c) => c.text.trim() === sentence && Boolean(c.sealed) === Boolean(sealed));
      if (same) return { ok: true, id: same.id, existing: true };
      const specChecks = customChecks?.length ? customChecks : [conceptCheckSpec(sentence)];
      const made = await claims.addClaim(
        { subjects: [{ kind: "concept", name: concept }], text: sentence, checks: specChecks, ...(sealed ? { sealed: true } : {}) },
        { publisher, scoped: false, concepts: true },
      );
      return "ok" in made ? { ok: true, id: made.id } : { error: made.error };
    },

    async setCases({ claim, cases, fromJob, budgetJob }) {
      if (!(await conceptOf(claim))) return { error: `claim "${claim}" is not about a Concept: cases test a claim on a Concept` };
      // A past job's case is added to the cases given, or to the ones the claim has.
      let given: unknown[] = cases ?? (await casesOf(claim)).map(({ id: _id, ...c }) => c);
      if (fromJob) {
        if (!deps.caseFromJob) return { error: "this server cannot make a case from a job" };
        const made = await deps.caseFromJob(fromJob);
        if ("error" in made) return made;
        given = [...given, made];
      }
      const parsed = caseSchema.array().safeParse(given);
      if (!parsed.success) return { error: "cases is a list of { workflow, input, params?, source? }" };
      const kept = parsed.data.filter(
        (c, i, all) => all.findIndex((x) => caseIdOf(x) === caseIdOf(c)) === i,
      );
      const problem = await validCases(kept, budgetJob);
      if (problem) return { error: problem };
      // Taken away: this claim's edge alone. The case, its other claims and every verdict on it stay.
      const wanted = new Set(kept.map(caseIdOf));
      for (const t of await linkedTo(claim)) if (!wanted.has(t.id)) await graph.edges.delete({ ref_id: t.edge_ref_id, edge: CLAIM_EDGES.TESTS });
      await link(claim, kept);
      return { ok: true, cases: await casesOf(claim) };
    },

    async trial({ claim, n, root, by, budgetJob }) {
      const each = await nOf(n, budgetJob);
      if (!each) return { error: `n is a whole number from 1 to ${TRIAL_N_MAX} (to ${BUDGETED_MAX} on a job with budget left): the samples of each case` };
      const concept = await conceptOf(claim);
      if (!concept) return { error: `claim "${claim}" is not about a Concept` };
      // A trial's root is observed on every sample, so its claims judge the runs:
      // only the claim's own Concept or one above it, never an unrelated tree.
      if (root && root !== concept && !(await ancestorsOf(concept)).has(root)) {
        return { error: `root "${root}" is not "${concept}" or a Concept above it: a trial observes the tree its claim's Concept is in` };
      }
      const cases = await (await casesRun(budgetJob))(claim);
      if (!cases.length) return { error: "this check has no case yet: add a message that tests it" };
      const batch: Batch = { id: newId(), concept, claim, total: 0, done: 0, errors: [] };
      const samples: Sampled[] = [];
      for (const c of cases) {
        const judges = await claimsOfCase(c.id, claim);
        for (let i = 0; i < each; i++) samples.push({ c, claims: judges, ...(root ? { root } : {}) });
      }
      await start(batch, { by, budgetJob }, samples);
      return { ok: true, batch };
    },

    async test(input) {
      const each = await nOf(input.n, input.budgetJob);
      if (!each) return { error: `n is a whole number from 1 to ${TRIAL_N_MAX} (to ${BUDGETED_MAX} on a job with budget left): the samples of each case` };
      if (!deps.branches) return { error: "a test needs the Concept branches (a graph): the other wording is read on one" };

      // Decide single-Concept vs multi-Concept path.
      let existingMulti: TestRecord | null = null;
      if (input.test) {
        const found = await readTest(input.test);
        if (!found) return { error: `no test "${input.test}"` };
        if (isMultiTest(found)) existingMulti = found;
      }
      const wantsMulti = Boolean(existingMulti || input.changes?.length || input.root || input.from);

      if (!wantsMulti) {
        // ── Legacy single-Concept path (100% backward-compatible) ──────────
        let rec: TestRecord;
        let both = false;
        if (input.test) {
          rec = (await readTest(input.test))!;
          both = true;
        } else {
          const concept = input.concept ?? "";
          const page = concept ? await pageOf(concept) : null;
          if (!page) return { error: `no Concept named "${concept}"` };
          const docs = (input.docs ?? "").trim();
          if (!docs) return { error: "the Concept needs some text" };
          if (docs === page.docs.trim()) return { error: "that is the Concept as it is: change something first" };
          const other = { version: page.versionWith(docs), docs };
          // The same two wordings again are the same test.
          const same = (await testsOf(concept)).find(
            (t) => !isMultiTest(t) && t.sides.some((s) => s.version === page.version) && t.sides.some((s) => s.version === other.version),
          );
          rec = same ?? {
            id: newId(),
            concept,
            createdAt: (deps.now?.() ?? new Date()).toISOString(),
            ...(input.by ? { by: input.by } : {}),
            sides: [{ version: page.version, docs: page.docs }, other],
          };
          if (!same) await writeJson(testsDir, `${rec.id}.json`, rec);
        }
        const concept = rec.concept;
        if ([...batches.values()].some((b) => b.test === rec.id)) return { error: "this test is running: its samples are still coming in" };
        const page = await pageOf(concept);
        if (!page) return { error: `no Concept named "${concept}"` };
        const o = orient(rec, page.version);
        if (!o.live) return { error: "neither wording of this test is the Concept now: test the change again against the Concept as it is" };
        const change = rec.sides[o.page === 0 ? 1 : 0];
        const list = await claimsOn(concept, { includeSealed: true });
        // Every case a check on the Concept is tested by, once, with every claim it tests.
        const cases = new Map<string, TestCase>();
        const casesOfClaim = await casesRun(input.budgetJob);
        for (const c of list) for (const t of await casesOfClaim(c.id)) if (!cases.has(t.id)) cases.set(t.id, t);
        if (!cases.size) return { error: "no check on this Concept has a case yet: add a message to one first" };

        const branch = branchOf(rec.id);
        await dropBranch(branch);
        await deps.branches.create({ name: branch, from: "main", ...(input.by ? { by: input.by } : {}) });
        try {
          await graph.nodes.writeMany([{ type: CONCEPT, data: { name: concept, docs: change.docs } }], "upsert", { namespace: branchNamespace(branch), embed: "later" });
          const on = await reader.activeVersion({ kind: "concept", name: concept }, branch);
          if (on !== change.version) throw new Error(`the branch's Concept reads as version ${on ?? "none"}, not the change's ${change.version}`);
        } catch (err) {
          await dropBranch(branch);
          return { error: `the change could not be set up to run: ${errorText(err)}` };
        }

        const have = new Map<string, Set<string>>();
        if (!both) {
          const mine = new Set((await testsOf(concept)).flatMap((t) => [branchOf(t.id), baseBranchOf(t.id)]));
          for (const c of list) {
            for (const s of (await verdictsOf(c.id, concept, mine, { includeSealed: true })).get(page.version) ?? []) {
              if (s.case) have.set(s.case, (have.get(s.case) ?? new Set()).add(s.run));
            }
          }
        }
        const samples: Sampled[] = [];
        for (const c of cases.values()) {
          const judges = await claimsOfCase(c.id);
          // A past job's case runs `each` a side: its replays are judged in pairs, and earlier ones are gone.
          const missing = both || c.source ? each : Math.max(0, each - (have.get(c.id)?.size ?? 0));
          for (let i = 0; i < missing; i++) samples.push({ c, claims: judges, side: "base" });
          for (let i = 0; i < each; i++) samples.push({ c, claims: judges, branch, side: "change" });
        }
        const batch: Batch = { id: newId(), concept, test: rec.id, total: 0, done: 0, errors: [] };
        return launchTest(rec, batch, input, samples, () => dropBranch(branch));
      }

      // ── Multi-Concept path (`root?`, `changes`, `from?`, or existing multi-Concept `test`) ──
      const cleanup = async (names: string[]) => {
        for (const b of names) await dropBranch(b);
      };

      if (existingMulti) {
        const rec = existingMulti;
        const root = rec.root ?? rec.concept;
        if ([...batches.values()].some((b) => b.test === rec.id)) return { error: "this test is running: its samples are still coming in" };
        const rootPage = await pageOf(root);
        if (!rootPage) return { error: `no Concept named "${root}"` };
        const mainTreeVersion = await readConceptTreeVersion(graph, rootPage.ref_id);
        const o = orientTest(rec, rootPage.version, mainTreeVersion);
        if (!o.live) return { error: "neither side of this test matches the Concept tree now: test the change again against the tree as it is" };
        const baseSide = rec.sides[o.page];
        const changeSide = rec.sides[o.page === 0 ? 1 : 0];
        const treeNames = await treeNamesOf(root);
        const allClaims = (await Promise.all(treeNames.map((n) => claimsOn(n, { includeSealed: true })))).flat();
        const cases = new Map<string, TestCase>();
        const casesOfClaim = await casesRun(input.budgetJob);
        for (const c of allClaims) for (const t of await casesOfClaim(c.id)) if (!cases.has(t.id)) cases.set(t.id, t);
        if (!cases.size) return { error: "no check on this Concept tree has a case yet: add a message to one first" };

        const createdBranches: string[] = [];
        let baseBranch: string | undefined;
        const changedBranch = branchOf(rec.id);
        try {
          if (baseSide.treeVersion !== mainTreeVersion && baseSide.changes) {
            baseBranch = baseBranchOf(rec.id);
            await dropBranch(baseBranch);
            await deps.branches.create({ name: baseBranch, from: "main", ...(input.by ? { by: input.by } : {}) });
            createdBranches.push(baseBranch);
            await applyChangesToNs(branchNamespace(baseBranch), new Map(Object.entries(baseSide.changes)));
          }
          await dropBranch(changedBranch);
          await deps.branches.create({ name: changedBranch, from: "main", ...(input.by ? { by: input.by } : {}) });
          createdBranches.push(changedBranch);
          await applyChangesToNs(branchNamespace(changedBranch), new Map(Object.entries(changeSide.changes ?? {})));
          // Each side's samples count toward the tree version it recorded: a
          // branch that does not read as that tree would put them on another.
          const treeOn = async (b: string) => {
            const ref = await reader.pageOn(root, b);
            return ref ? await readConceptTreeVersion(graph, ref) : null;
          };
          for (const [b, side] of [[changedBranch, changeSide], ...(baseBranch ? [[baseBranch, baseSide] as const] : [])] as const) {
            const on = await treeOn(b);
            if (side.treeVersion && on !== side.treeVersion) throw new Error(`the branch's tree reads as version ${on ?? "none"}, not the side's ${side.treeVersion}`);
          }
        } catch (err) {
          await cleanup(createdBranches);
          return { error: `the change could not be set up to run: ${errorText(err)}` };
        }

        const samples: Sampled[] = [];
        for (const c of cases.values()) {
          const judges = await claimsOfCase(c.id);
          for (let i = 0; i < each; i++) samples.push({ c, claims: judges, ...(baseBranch ? { branch: baseBranch } : {}), root, side: "base" });
          for (let i = 0; i < each; i++) samples.push({ c, claims: judges, branch: changedBranch, root, side: "change" });
        }
        const batch: Batch = { id: newId(), concept: root, test: rec.id, total: 0, done: 0, errors: [] };
        return launchTest(rec, batch, input, samples, () => cleanup(createdBranches));
      }

      // New multi-Concept test (`changes` or single-Concept `{ concept, docs }` with `from`/`root`).
      const rawChanges: ConceptChange[] = input.changes?.length
        ? input.changes
        : input.concept && input.docs !== undefined
          ? [{ concept: input.concept, docs: input.docs }]
          : [];
      if (!rawChanges.length) return { error: "knowledge/test: provide `changes` (or `concept` + `docs`)" };
      const seenNames = new Set<string>();
      for (const ch of rawChanges) {
        const name = ch.concept?.trim();
        if (!name) return { error: "each change needs a non-empty `concept` name" };
        if (seenNames.has(name)) return { error: `duplicate Concept "${name}" in changes` };
        seenNames.add(name);
        if (ch.docs !== null && !ch.docs.trim()) return { error: `Concept "${name}" needs some text, or pass docs: null to remove it` };
      }

      let baseRec: TestRecord | null = null;
      const baseOverrides = new Map<string, SideSnapshot>();
      if (input.from) {
        baseRec = await readTest(input.from);
        if (!baseRec) return { error: `no base test "${input.from}"` };
        if (baseRec.sides[1].changes) {
          for (const [k, v] of Object.entries(baseRec.sides[1].changes)) baseOverrides.set(k, v);
        } else {
          baseOverrides.set(baseRec.concept, { docs: baseRec.sides[1].docs });
        }
      }

      // Resolve `root`: explicit > `from` test's root > top ancestor of first changed Concept.
      let root = input.root?.trim() || baseRec?.root || baseRec?.concept || "";
      if (!root) {
        const first = rawChanges[0]!;
        root = (await rootAncestorOf(first.concept)) ?? (first.parent ? await rootAncestorOf(first.parent) : null) ?? "";
      }
      if (!root) return { error: `could not determine root Concept for "${rawChanges[0]!.concept}" — pass \`root\` explicitly` };
      const rootPage = await pageOf(root);
      if (!rootPage) return { error: `no Concept named "${root}"` };
      const mainTreeVersion = await readConceptTreeVersion(graph, rootPage.ref_id);
      if (!mainTreeVersion) return { error: `could not read Concept tree version for "${root}"` };

      // Build symmetric base & changed snapshot maps for every touched Concept.
      const baseSnapshots = new Map<string, SideSnapshot>(baseOverrides);
      const changedOverrides = new Map<string, SideSnapshot>(baseOverrides);
      for (const ch of rawChanges) {
        const name = ch.concept.trim();
        if (name === root && ch.docs === null) return { error: `cannot remove the root Concept "${root}"` };
        const mainNode = await conceptIn(graph.namespace, name);
        if (!baseSnapshots.has(name)) {
          // The whole Concept as it is, its description even when empty and the
          // Concept it is under, so either side can be put back: a removal undone
          // goes back under its parent, an added description is cleared.
          const parent = mainNode ? await parentNameOf(graph.namespace, mainNode.ref_id) : undefined;
          baseSnapshots.set(name, mainNode ? { docs: mainNode.docs, description: mainNode.description, ...(parent ? { parent } : {}) } : null);
        }
        const onBase = baseSnapshots.get(name) ?? null;
        if (ch.docs === null) {
          if (!onBase) return { error: `cannot remove "${name}": no such Concept on the base side` };
          changedOverrides.set(name, null);
        } else {
          const docs = ch.docs.trim();
          const description = ch.description !== undefined ? ch.description : onBase?.description;
          const parent = ch.parent !== undefined ? ch.parent : onBase?.parent;
          if (!mainNode && !parent) return { error: `"${name}" does not exist yet — provide \`parent\` to add a new Concept` };
          changedOverrides.set(name, { docs, ...(description !== undefined ? { description } : {}), ...(parent !== undefined ? { parent } : {}) });
        }
      }
      const broken = await orphaned(graph.namespace, changedOverrides);
      if (broken) return { error: broken };

      // Collect all claims & cases across the `root` subtree on main.
      const treeNames = await treeNamesOf(root);
      const allClaims = (await Promise.all(treeNames.map((n) => claimsOn(n, { includeSealed: true })))).flat();
      const cases = new Map<string, TestCase>();
      const casesOfClaim = await casesRun(input.budgetJob);
      for (const c of allClaims) for (const t of await casesOfClaim(c.id)) if (!cases.has(t.id)) cases.set(t.id, t);
      if (!cases.size) return { error: "no check on this Concept tree has a case yet: add a message to one first" };

      const candId = newId();
      const createdBranches: string[] = [];
      let baseBranch: string | undefined;
      let changedBranch = branchOf(candId);
      let baseVersion = rootPage.version;
      let baseTreeVersion = mainTreeVersion;
      let baseDocs = rootPage.docs;
      let changedVersion = "";
      let changedTreeVersion = "";
      let changedDocs = "";

      try {
        if (baseOverrides.size > 0) {
          baseBranch = baseBranchOf(candId);
          await dropBranch(baseBranch);
          await deps.branches.create({ name: baseBranch, from: "main", ...(input.by ? { by: input.by } : {}) });
          createdBranches.push(baseBranch);
          await applyChangesToNs(branchNamespace(baseBranch), baseOverrides);
          const baseRootRef = await reader.pageOn(root, baseBranch);
          if (!baseRootRef) throw new Error(`root Concept "${root}" missing on base branch`);
          const baseRootNode = await conceptIn(branchNamespace(baseBranch), root);
          baseVersion = (await readConceptVersion(graph, baseRootRef)) ?? rootPage.version;
          baseTreeVersion = (await readConceptTreeVersion(graph, baseRootRef)) ?? mainTreeVersion;
          baseDocs = baseRootNode?.docs ?? rootPage.docs;
        }
        await dropBranch(changedBranch);
        await deps.branches.create({ name: changedBranch, from: "main", ...(input.by ? { by: input.by } : {}) });
        createdBranches.push(changedBranch);
        await applyChangesToNs(branchNamespace(changedBranch), changedOverrides);
        const changedRootRef = await reader.pageOn(root, changedBranch);
        if (!changedRootRef) throw new Error(`root Concept "${root}" missing on changed branch`);
        const changedRootNode = await conceptIn(branchNamespace(changedBranch), root);
        changedVersion = (await readConceptVersion(graph, changedRootRef)) ?? "";
        changedTreeVersion = (await readConceptTreeVersion(graph, changedRootRef)) ?? "";
        changedDocs = changedRootNode?.docs ?? "";
      } catch (err) {
        await cleanup(createdBranches);
        return { error: `the change could not be set up to run: ${errorText(err)}` };
      }

      if (!changedTreeVersion || changedTreeVersion === baseTreeVersion) {
        await cleanup(createdBranches);
        return { error: "that is the Concept tree as it is: change something first" };
      }

      const existingSame = (await testsOf(root)).find(
        (t) =>
          isMultiTest(t) &&
          t.sides.some((s) => s.treeVersion === baseTreeVersion) &&
          t.sides.some((s) => s.treeVersion === changedTreeVersion),
      );
      let rec: TestRecord;
      if (existingSame) {
        if ([...batches.values()].some((b) => b.test === existingSame.id)) {
          await cleanup(createdBranches);
          return { error: "this test is running: its samples are still coming in" };
        }
        rec = existingSame;
        // Re-create branch(es) under the existing test id so branch names stay consistent.
        await cleanup(createdBranches);
        createdBranches.length = 0;
        baseBranch = undefined;
        changedBranch = branchOf(rec.id);
        try {
          if (baseOverrides.size > 0) {
            baseBranch = baseBranchOf(rec.id);
            await dropBranch(baseBranch);
            await deps.branches.create({ name: baseBranch, from: "main", ...(input.by ? { by: input.by } : {}) });
            createdBranches.push(baseBranch);
            await applyChangesToNs(branchNamespace(baseBranch), baseOverrides);
          }
          await dropBranch(changedBranch);
          await deps.branches.create({ name: changedBranch, from: "main", ...(input.by ? { by: input.by } : {}) });
          createdBranches.push(changedBranch);
          await applyChangesToNs(branchNamespace(changedBranch), changedOverrides);
        } catch (err) {
          await cleanup(createdBranches);
          return { error: `the change could not be set up to run: ${errorText(err)}` };
        }
      } else {
        const originTreeVersion = baseRec ? (baseRec.originTreeVersion ?? baseRec.sides[0].treeVersion ?? mainTreeVersion) : mainTreeVersion;
        rec = {
          id: candId,
          concept: root,
          root,
          ...(input.from ? { from: input.from } : {}),
          originTreeVersion,
          changes: rawChanges,
          createdAt: (deps.now?.() ?? new Date()).toISOString(),
          ...(input.by ? { by: input.by } : {}),
          sides: [
            {
              version: baseVersion,
              docs: baseDocs,
              treeVersion: baseTreeVersion,
              changes: Object.fromEntries(baseSnapshots),
            },
            {
              version: changedVersion,
              docs: changedDocs,
              treeVersion: changedTreeVersion,
              changes: Object.fromEntries(changedOverrides),
            },
          ],
        };
        await writeJson(testsDir, `${rec.id}.json`, rec);
      }

      // Top up base side to `each` runs per case (by `treeVersion`), and run `each` on the changed side.
      const have = new Map<string, Set<string>>();
      const mine = new Set((await testsOf(root)).flatMap((t) => [branchOf(t.id), baseBranchOf(t.id)]));
      for (const c of allClaims) {
        const conceptName = await conceptOf(c.id);
        if (!conceptName) continue;
        for (const s of (await verdictsOf(c.id, conceptName, mine, { includeSealed: true, scope: "tree" })).get(baseTreeVersion) ?? []) {
          if (s.case) have.set(s.case, (have.get(s.case) ?? new Set()).add(s.run));
        }
      }
      const samples: Sampled[] = [];
      for (const c of cases.values()) {
        const judges = await claimsOfCase(c.id);
        const missing = c.source ? each : Math.max(0, each - (have.get(c.id)?.size ?? 0));
        for (let i = 0; i < missing; i++) samples.push({ c, claims: judges, ...(baseBranch ? { branch: baseBranch } : {}), root, side: "base" });
        for (let i = 0; i < each; i++) samples.push({ c, claims: judges, branch: changedBranch, root, side: "change" });
      }
      const batch: Batch = { id: newId(), concept: root, test: rec.id, total: 0, done: 0, errors: [] };
      return launchTest(rec, batch, input, samples, () => cleanup(createdBranches));
    },

    running(test) {
      return [...batches.values()].some((b) => b.test === test);
    },

    async use({ test, by, proposer }) {
      const rec = await readTest(test);
      if (!rec) return { error: `no test "${test}"` };
      if ([...batches.values()].some((b) => b.test === rec.id)) return { error: "this test is running: use it once its samples are in" };
      const root = rec.root ?? rec.concept;
      const page = await pageOf(root);
      if (!page) return { error: `no Concept named "${root}"` };

      if (!isMultiTest(rec)) {
        // Legacy single-Concept `use` (100% backward-compatible).
        const o = orient(rec, page.version);
        if (!o.live) return { error: "neither wording of this test is the Concept now: test the change again against the Concept as it is" };
        const change = rec.sides[o.page === 0 ? 1 : 0];
        const source = (await deps.sources?.fromGit([rec.concept]))?.get(rec.concept);
        const ownPath = source && !source.checkout && source.repository ? ownPagePath(source.set, source.file) : null;
        if (source && ownPath) {
          // Strut's own page, on a server that cannot write it: the file as it would be, for a pull request.
          const now = await deps.sources!.pageOf(rec.concept);
          if (!now) return { error: `"${rec.concept}" is a Concept strut ships, and its current file could not be read` };
          return { ok: true, pullRequest: { repository: source.repository!, files: [{ path: ownPath, text: renderConceptPage({ ...now.page, docs: change.docs }) }] } };
        }
        if (source) {
          // A Concept from git is never changed in the graph (src/concept-sources.ts): its file is, on a person's yes.
          const now = await deps.sources!.pageOf(rec.concept);
          if (!now || !proposer) return { error: `"${rec.concept}" is a Concept ${source.set} ships: a change to it is a proposal into its checkout, and this call cannot make one` };
          const r = await deps.sources!.propose([{ source, text: renderConceptPage({ ...now.page, docs: change.docs }) }], { by: proposer, cause: `test ${rec.id}` });
          if (r.proposed[0]) return { ok: true, proposed: r.proposed[0] };
          return { error: `"${rec.concept}" is a Concept ${source.set} ships, and it is not changed here: ${r.skipped[0]?.why ?? source.why ?? "this strut server has no checkout to write it to"}` };
        }
        await graph.nodes.writeMany([{ type: CONCEPT, data: { name: rec.concept, docs: change.docs } }], "upsert", { embed: "later" });
        deps.history?.touch({ cause: `test ${rec.id}: ${rec.concept} takes the wording tested against it`, ...(by ? { actor: by } : {}) });
        return { ok: true, landed: true };
      }

      // ── Atomic multi-Concept `use` (Contract §2; Evan's 2026-12-03 ruling) ──
      const mainTreeVersion = await readConceptTreeVersion(graph, page.ref_id);
      const o = orientTest(rec, page.version, mainTreeVersion);
      if (!o.live) return { error: "neither side of this test matches the Concept tree now: test the change again against the tree as it is" };
      const target = rec.sides[o.page === 0 ? 1 : 0];
      const targetChanges = target.changes ?? {};
      const names = Object.keys(targetChanges);
      if (!names.length) return { error: `test "${rec.id}" has no Concept changes to apply` };

      // 1. Pre-flight ALL changes before writing a single node or proposal.
      const gitMap = (await deps.sources?.fromGit(names)) ?? new Map();
      const effective = new Map<string, SideSnapshot>();
      const gitPages: Array<{ name: string; source: NonNullable<ReturnType<typeof gitMap.get>>; snap: SideSnapshot; currentPage?: Awaited<ReturnType<ConceptSources["pageOf"]>> }> = [];
      const ownPages: Array<{ repository: string; path: string; text: string | null }> = [];
      const ordinary = new Map<string, SideSnapshot>();

      for (const name of names) {
        const snap = targetChanges[name]!;
        const cur = await conceptIn(graph.namespace, name);
        if (snap === null && !cur) continue;
        if (snap !== null && cur && cur.docs === snap.docs && (snap.description === undefined || cur.description === snap.description)) continue;
        effective.set(name, snap);
        const source = gitMap.get(name);
        const ownPath = source && !source.checkout && source.repository ? ownPagePath(source.set, source.file) : null;
        if (source && ownPath) {
          const currentPage = snap !== null ? await deps.sources!.pageOf(name) : undefined;
          if (snap !== null && !currentPage) return { error: `"${name}" is a Concept strut ships, and its current file could not be read (nothing was changed)` };
          ownPages.push({ repository: source.repository!, path: ownPath, text: snap === null ? null : renderConceptPage(nextPageOf(currentPage!.page, snap)) });
        } else if (source) {
          if (!source.checkout) {
            return {
              error: `"${name}" is a Concept ${source.set} ships, and it is not changed here: ${source.why ?? "this strut server has no checkout to write it to"} (nothing was changed)`,
            };
          }
          if (!proposer) {
            return {
              error: `"${name}" is a Concept ${source.set} ships: a change to it is a proposal into its checkout, and this call cannot make one (nothing was changed)`,
            };
          }
          const currentPage = snap !== null ? await deps.sources!.pageOf(name) : undefined;
          if (snap !== null && !currentPage) {
            return { error: `"${name}" is a Concept ${source.set} ships, and its current file could not be read (nothing was changed)` };
          }
          gitPages.push({ name, source, snap, currentPage });
        } else {
          if (snap === null && name === root) return { error: `cannot remove the root Concept "${root}" (nothing was changed)` };
          if (snap !== null && !cur) {
            if (!snap.parent) return { error: `new Concept "${name}" has no parent (nothing was changed)` };
            const parentOnMain = await conceptIn(graph.namespace, snap.parent);
            const parentAdded = targetChanges[snap.parent] !== undefined && targetChanges[snap.parent] !== null;
            if (!parentOnMain && !parentAdded) {
              return { error: `parent Concept "${snap.parent}" for new Concept "${name}" does not exist (nothing was changed)` };
            }
          }
          ordinary.set(name, snap);
        }
      }

      if (!effective.size) return { ok: true, landed: true };
      const broken = await orphaned(graph.namespace, effective);
      if (broken) return { error: `${broken} (nothing was changed)` };

      // 2. Propose all git-sourced Concepts first; refuse before ordinary writes if any skip.
      let proposed: ProposedCheckout[] = [];
      if (gitPages.length > 0) {
        const r = await deps.sources!.propose(
          gitPages.map(({ source, snap, currentPage }) => (snap === null ? { source } : { source, text: renderConceptPage(nextPageOf(currentPage!.page, snap)) })),
          { by: proposer!, cause: `test ${rec.id}` },
        );
        if (r.skipped.length > 0) {
          const s = r.skipped[0]!;
          return { error: `"${s.name}" is a Concept ${s.source} ships, and it is not changed here: ${s.why} (nothing was changed)` };
        }
        proposed = r.proposed;
      }

      // 3. The graph's Concepts in one transaction (edits, additions, their
      // links, removals): all of them land, or none. A proposal made above is
      // a person's to accept, and stays whatever happens here.
      if (ordinary.size > 0) {
        try {
          await applyChangesToNs(graph.namespace, ordinary);
        } catch (err) {
          return { error: `the graph's Concepts were not changed (none of them): ${errorText(err)}${proposed.length ? ` — the proposal(s) for the Concepts from git stand: ${proposed.flatMap((p) => p.pages.map((g) => g.name)).join(", ")}` : ""}` };
        }
        deps.history?.touch({ cause: `test ${rec.id}: ${root} tree takes ${effective.size} change(s)`, ...(by ? { actor: by } : {}) });
      }
      return {
        ok: true,
        ...(ordinary.size > 0 ? { landed: true as const } : {}),
        ...(proposed.length > 0 ? { proposed: proposed[0], ...(proposed.length > 1 ? { proposals: proposed } : {}) } : {}),
        ...(ownPages.length ? { pullRequest: { repository: ownPages[0]!.repository, files: ownPages.map(({ path, text }) => ({ path, text })) } } : {}),
      };
    },

    async sample({ workflow, run }) {
      const s = await deps.store.getRunSummary(workflow, run).catch(() => null);
      if (!s?.trial) return null;
      const files = await artifactsCap.list(run).catch(() => [] as string[]);
      return {
        status: s.status,
        input: s.input,
        ...(s.output !== undefined ? { output: s.output } : {}),
        ...(s.error?.message ? { error: s.error.message } : {}),
        ...(files.length ? { files } : {}),
      };
    },

    async seed(pages, speaker) {
      const problems: string[] = [];
      const said = (line: string) => {
        problems.push(line);
        console.warn(`[trials] ${line}`);
      };
      for (const page of pages) {
        try {
          const have = await claimsOn(page.name);
          // Seeds match git: the seeder's own claim on a sentence its file no longer carries is retired.
          const texts = new Set(page.claims.map((c) => c.text));
          for (const old of have) {
            if (old.speaker !== speaker || texts.has(old.text.trim())) continue;
            const gone = await claims.retireClaim(old.id, { publisher: speaker, scoped: false, concepts: true });
            if (!("ok" in gone)) said(`${page.name}: a claim its file no longer carries was not retired: ${gone.error}`);
          }
          for (const c of page.claims) {
            if (!c.text || c.text.includes("{{")) continue;
            let id = have.find((x) => x.text.trim() === c.text)?.id;
            if (!id) {
              // The checks the file names (a workflow's claims block takes the same), else a model reading the work.
              const checks = c.checks?.length ? c.checks : [conceptCheckSpec(c.text)];
              const made = await claims.addClaim({ subjects: [{ kind: "concept", name: page.name }], text: c.text, checks }, { publisher: speaker, scoped: false, concepts: true });
              if (!("ok" in made)) {
                said(`${page.name}: its claim "${c.text.slice(0, 80)}" was not recorded: ${made.error}`);
                continue;
              }
              id = made.id;
            }
            // The file's cases are added to whatever the claim has; none is taken away.
            const linked = new Set((await linkedTo(id)).map((t) => t.id));
            const added = c.cases.filter((x) => !linked.has(caseIdOf(x)));
            if (added.length) await link(id, added.slice(0, Math.max(0, CASES_MAX - linked.size)));
          }
        } catch (err) {
          said(`${page.name}: its claims were not recorded: ${errorText(err)}`);
        }
      }
      return problems;
    },

    isEvalJob(job) {
      return evalJobs.has(job);
    },

    markEval(job) {
      return markEval(job);
    },

    async sweep() {
      if (!deps.branches) return;
      for (const b of await deps.branches.list().catch(() => [])) if (b.name.startsWith(TEST_BRANCH)) await dropBranch(b.name);
    },
  };
  return cap;
}
