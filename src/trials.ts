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
 * A trial or a test under way can be STOPPED (`stop`): nothing more of it
 * starts, its runs in flight are cancelled, and it ends with the verdicts
 * it has.
 *
 * On disk, under `<dataDir>/trials/`: `tests/<id>.json`. What is running is
 * in memory only: a restart forgets the samples not yet started, and
 * `sweep` drops the branch they left.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { branchNamespace, type BranchesCapability } from "./branches.js";
import { fileArtifactsCapability, type ArtifactsCapability } from "./capabilities.js";
import type { CheckSpecInput, ClaimsAuthoring } from "./claims-authoring.js";
import { caseSchema, type Case, type CasePerson, type CaseStart, type ClaimSet, type PageClaim } from "./claims-schemas.js";
import { parseConceptFile, renderConceptPage, type ConceptFiles } from "./concept-seed.js";
import { applyTextEdits, type TextEdit } from "./graph/text-edits.js";
import type { ConceptSources, ProposedCheckout } from "./concept-sources.js";
import type { RunResult, RunTrial, StepContext } from "./core.js";
import { bootEnv } from "./env.js";
import { DRAINING } from "./drain.js";
import { conversationsOf, heldOutOf, isLoop, scrubber, type DatasetInfo, type DatasetSample } from "./datasets.js";
import type { GraphBackend } from "./graph/backend.js";
import { cutSql, graphCutOf } from "./graph/cut.js";
import { CLAIM_EDGES, SEALED_CLAIMS_NAMESPACE, TESTCASE_TYPE, canonicalParams, subjectName, testCaseId, type ConceptVersionScope, type EvidenceRow, type SubjectRef, type TestCaseRow } from "./graph/claims.js";
import { conceptVersionOf, readConceptTreeVersion, readConceptVersion } from "./graph/concept-version.js";
import { compareClaimStats, type CompareOutcome } from "./graph/claim-stats.js";
import { BRANCH_NAMESPACE_PREFIX } from "./graph/search.js";
import { budgetSpentMessage, jobRoot, readJobRecord, trialJobId, type JobBudget } from "./jobs.js";
import { claimOf, conceptCheckSpec, type KnowledgeClaim } from "./knowledge.js";
import { caseFromJob } from "./job-case.js";
import { generateRefutedTestCases, type GenerateRefutedCasesOptions, type GenerateRefutedCasesResult } from "./refuted-cases.js";
import { runConcepts } from "./run-concepts.js";
import { pathInside } from "./links.js";
import { isAdminPage, sealedCaller } from "./sealed.js";
import { listProposals, proposalsRoot, type Proposal } from "./proposals.js";
import { hiddenRun } from "./runs.js";
import type { RunStore } from "./store.js";
import type { VerifiedCheck } from "./verify.js";
import { membersOf, type RunRef } from "./work.js";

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
/** Default trial samples in flight at once, across every batch (`STRUT_TRIAL_CONCURRENCY`). */
export const DEFAULT_TRIAL_CONCURRENCY = 4;
/** Who a claim strut's own page files carry is by. */
export const SEED_SPEAKER = "strut";
/** A test's branch: `test-<id>`. */
const TEST_BRANCH = "test-";
/** Why a case that starts fresh does not run on a branch that names versions
 *  (src/branch-versions.ts): its strut holds the branch's pages and params alone. */
export const freshOnVersions = (branch: string): string =>
  `the branch "${branch}" names other versions of workflows or steps, and a case that starts fresh (\`start\`) runs on a strut server of its own, which does not get them`;
/** The most arms (branches) one trial runs and compares. */
export const ARMS_MAX = 8;
/** The most cases a trial of a task set runs: a benchmark's size. The budget is the limit below it. */
export const SET_CASES_MAX = 1000;

/** How one sample ended, as its trial's record keeps it. `done`: it ran
 *  and its checks had their say (`verdicts`, maybe none). `lost`: what it
 *  runs on failed — a provider that did not answer, a connection that
 *  broke, nothing to run it in — so it says nothing of the work and is left
 *  out of every count (`why`). `unrun`: it was not run (the budget was
 *  spent, a page it needs is gone, the trial was stopped). `queued` and
 *  `running`: not ended; either one a restart finds is run again. */
export type TrialSampleState = "queued" | "running" | "done" | "lost" | "unrun";

/** A sample's end, as `sampleRun` answers it; `queued`: it did not start
 *  because the server is draining, and a restart runs it. */
interface SampleOutcome {
  state: "done" | "lost" | "unrun" | "queued";
  run?: string;
  why?: string;
  error?: string;
  missed?: TrialSaid[];
}

/** One sample of a kept trial: its arm and case, and how it ended. */
export interface TrialSampleRecord {
  arm: number;
  case: string;
  state: TrialSampleState;
  run?: string;
  /** Why it was lost or not run; of one that is done, why its checks' pass did not finish. */
  why?: string;
  /** The error its run ended on, the work's own (`lostOf` answers none): it failed, whatever its checks could read. */
  error?: string;
  /** Each claim's word on it: supports or not. A claim that gave none is false when the run ended on an `error`. */
  verdicts?: Record<string, boolean>;
  /** Each claim with a check that could not run on it, and why. */
  missed?: TrialSaid[];
  ms?: number;
  cost?: number;
}

/**
 * A TRIAL, kept (`<dataDir>/trials/runs/<id>.json`, the batch's id): what it
 * runs — a claim's cases or a task set's (`package`) — on each of its ARMS,
 * each a branch (main: none), `n` samples of every case on every arm, and
 * how each sample ended. An EXPERIMENT RUN is one: a task set across arms
 * (plans/datasets-and-training.md item 2). Written at each sample's end, so
 * a restart runs again what it cut short (`sweep`).
 */
export interface TrialRecord {
  id: string;
  at: string;
  ended?: string;
  by?: string;
  budgetJob?: string;
  claim?: string;
  package?: string;
  root?: string;
  n: number;
  /** Each arm's branch, `main` for main; the first is the one each other is compared with. */
  arms: string[];
  /** Each case it runs, by id: its request in a line and its workflow. */
  cases: Record<string, { request: string; workflow: string }>;
  samples: TrialSampleRecord[];
  /** `stopped`: it ended before every sample was run, for `stopped`. */
  status: "running" | "done" | "stopped";
  /** Who stopped it, in a line (`stop`): from then on no sample of it starts, after a restart too. */
  stopped?: string;
  /** Its samples keep their model calls (`RunTrial.record`, src/model-calls.ts). */
  record?: true;
  /** The dataset last built from it (src/datasets.ts), what it holds. */
  dataset?: DatasetInfo;
}

/** How one arm, a claim on it or a case on it did: samples judged
 *  (`outcomeOf`) and of those, how many passed. */
export interface TrialTally {
  passed: number;
  judged: number;
}

/** An arm against the first: two-sided Fisher exact `p`, `better` or `worse` only when p < 0.05. */
export interface TrialCompare {
  outcome: CompareOutcome;
  p: number | null;
  shareDelta: number | null;
}

/** A kept trial, read: each arm's tally, time and cost, the compare of each
 *  arm with the first (over samples, and claim by claim), each case by arm,
 *  the samples that failed and those left out. A sealed claim's text and
 *  what its check said only for a caller who may read them. A HIDDEN task,
 *  one that sealed claims alone test (`sealed`), is its counts and nothing
 *  else to any other caller. */
export interface TrialView {
  id: string;
  at: string;
  ended?: string;
  by?: string;
  status: TrialRecord["status"];
  stopped?: string;
  claim?: string;
  package?: string;
  n: number;
  budget?: JobBudget & { job: string };
  arms: Array<
    TrialTally & {
      branch: string;
      samples: number;
      /** Ended and judged, ended with no verdict, lost, not run, still to come. */
      done: number;
      lost: number;
      unrun: number;
      left: number;
      /** What its samples took (milliseconds, the done ones') and cost (dollars, every one's). */
      ms: number;
      cost: number;
      /** Against the first arm, over samples (each passed when every check did); absent on the first. */
      compare?: TrialCompare;
    }
  >;
  claims: Array<{ id: string; text?: string; sealed?: true; arms: Array<TrialTally & { compare?: TrialCompare }> }>;
  cases: Array<{ id: string; request?: string; sealed?: true; arms: Array<TrialTally & { lost: number }> }>;
  /** The samples that failed: the run (`sample` opens it), the error it ended on, and what each check that failed it said. */
  failed: Array<{ arm: string; case: string; workflow: string; run: string; error?: string; said: TrialSaid[] }>;
  /** Samples with no verdict, a line each: lost to what they run on, not
   *  run, or `done` with a check that could not run, or that no check judged. */
  left: Array<{ arm: string; case: string; state: "lost" | "unrun" | "done"; workflow?: string; run?: string; why?: string }>;
  /** Its samples keep their model calls, and the dataset last built from them. */
  record?: true;
  dataset?: DatasetInfo;
}

/** What a claim's check said of a sample it failed, or why it could not run on one. */
export interface TrialSaid {
  claim: string;
  content: string;
}

/** What a kept trial's view is read with, beside its record. */
export interface TrialReads {
  /** Each claim's sentence, and whether it is sealed, as the caller may read it. */
  texts?: ReadonlyMap<string, { text?: string; sealed?: boolean }>;
  /** The hidden tasks among its cases; `open`: the caller may read them. */
  hidden?: ReadonlySet<string>;
  open?: boolean;
  /** What the checks that failed a sample said, by its run, as the caller may read it. */
  said?: ReadonlyMap<string, TrialSaid[]>;
  budget?: JobBudget & { job: string };
}

/** How a sample came out: failed by the error its run ended on or by any
 *  check, passed when each check that had something to say held, undefined with
 *  no verdict: nothing judged it, or a check that might have failed it could
 *  not run. With `claim`, by that claim's checks alone. */
function outcomeOf(x: TrialSampleRecord, claim?: string): boolean | undefined {
  if (x.state !== "done" || !x.verdicts) return undefined;
  const verdicts = claim === undefined ? Object.values(x.verdicts) : claim in x.verdicts ? [x.verdicts[claim]!] : [];
  if (verdicts.includes(false) || (claim === undefined && x.error !== undefined)) return false;
  const short = claim === undefined ? !!x.why || !!x.missed?.length : !!x.missed?.some((m) => m.claim === claim);
  return verdicts.length && !short ? true : undefined;
}

/** A sample that failed. */
const failedSample = (x: TrialSampleRecord): x is TrialSampleRecord & { run: string } => !!x.run && outcomeOf(x) === false;

/** A kept trial in a line, for a list. */
export interface TrialSummary {
  id: string;
  at: string;
  ended?: string;
  by?: string;
  status: TrialRecord["status"];
  claim?: string;
  package?: string;
  n: number;
  arms: string[];
  cases: number;
  samples: number;
  done: number;
  lost: number;
  left: number;
  cost: number;
  budget?: JobBudget & { job: string };
}

/** Why a sample's run says nothing of the work, or undefined: the budget
 *  refused it (`unrun`), or what it runs on failed (`lost`) — the model's
 *  provider answered 429 or 5xx (or was overloaded), a connection broke or
 *  could not be made (a host that did not resolve: the network was down), or
 *  it was cancelled. A run the work ended badly (a 400, a step that threw,
 *  too many steps) is the work's, and counts. */
export function lostOf(res: Pick<RunResult, "status" | "error">): SampleOutcome | undefined {
  if (res.status === "success" || res.status === "waiting") return undefined;
  // The server is draining for a restart: the sample waits for it.
  if (res.error?.message?.includes(DRAINING)) return { state: "queued", why: res.error.message };
  if (res.error?.budget) return { state: "unrun", why: `the budget was spent: ${res.error.message}` };
  if (res.status === "cancelled") return { state: "lost", why: "the run was cancelled" };
  const m = res.error?.message ?? "";
  if (/\(HTTP (?:429|5\d\d)\b/.test(m) || /\b(?:overloaded|rate.?limit(?:ed)?|service unavailable|bad gateway|gateway time-?out)\b/i.test(m)) return { state: "lost", why: `the model's provider did not answer: ${m.slice(0, 300)}` };
  if (/\b(?:fetch failed|socket hang up|Cannot connect to API|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET|other side closed)\b/.test(m)) return { state: "lost", why: `a connection broke: ${m.slice(0, 300)}` };
  return undefined;
}

/** Pure: a kept trial read (`TrialView`), with what its reader may see (`TrialReads`). */
export function trialView(rec: TrialRecord, { texts = new Map(), hidden = new Set(), open = false, said = new Map(), budget }: TrialReads = {}): TrialView {
  const shown = (x: { case: string }) => open || !hidden.has(x.case);
  const tally = (list: readonly TrialSampleRecord[], claim?: string): TrialTally => {
    const outcomes = list.map((x) => outcomeOf(x, claim)).filter((o) => o !== undefined);
    return { passed: outcomes.filter(Boolean).length, judged: outcomes.length };
  };
  const versus = (first: TrialTally, other: TrialTally): TrialCompare => compareClaimStats(first, other);
  const byArm = rec.arms.map((_, i) => rec.samples.filter((x) => x.arm === i));
  const arms = rec.arms.map((branch, i) => {
    const list = byArm[i]!;
    const t = tally(list);
    return {
      branch,
      samples: list.length,
      ...t,
      done: list.filter((x) => x.state === "done").length,
      lost: list.filter((x) => x.state === "lost").length,
      unrun: list.filter((x) => x.state === "unrun").length,
      left: list.filter((x) => x.state === "queued" || x.state === "running").length,
      ms: list.reduce((n, x) => n + (x.state === "done" ? (x.ms ?? 0) : 0), 0),
      cost: Math.round(list.reduce((n, x) => n + (x.cost ?? 0), 0) * 1e4) / 1e4,
      ...(i > 0 ? { compare: versus(tally(byArm[0]!), t) } : {}),
    };
  });
  const claimIds = [...new Set(rec.samples.flatMap((x) => Object.keys(x.verdicts ?? {})))].sort();
  const claims = claimIds.map((id) => {
    const t = texts.get(id);
    const first = tally(byArm[0]!, id);
    return {
      id,
      ...(t?.text !== undefined ? { text: t.text } : {}),
      ...(t?.sealed ? { sealed: true as const } : {}),
      arms: byArm.map((list, i) => {
        const tt = tally(list, id);
        return i > 0 ? { ...tt, compare: versus(first, tt) } : tt;
      }),
    };
  });
  const cases = Object.entries(rec.cases).map(([id, c]) => ({
    id,
    ...(shown({ case: id }) ? { request: c.request } : {}),
    ...(hidden.has(id) ? { sealed: true as const } : {}),
    arms: byArm.map((list) => {
      const mine = list.filter((x) => x.case === id);
      return { ...tally(mine), lost: mine.filter((x) => x.state === "lost").length };
    }),
  }));
  const failed = rec.samples
    .filter(failedSample)
    .filter(shown)
    .map((x) => ({ arm: rec.arms[x.arm]!, case: x.case, workflow: rec.cases[x.case]?.workflow ?? "", run: x.run, ...(x.error !== undefined ? { error: x.error } : {}), said: said.get(x.run) ?? [] }));
  // Why its checks' pass did not finish, else why each check could not run (a sealed claim's only for who may read it).
  const whyOf = (x: TrialSampleRecord): string => {
    const read = (x.missed ?? []).filter((m) => open || (texts.has(m.claim) && !texts.get(m.claim)!.sealed));
    return x.why ?? ([...new Set(read.map((m) => m.content))].join("; ") || (x.missed ? "a check could not run" : "no check judged it"));
  };
  const left = rec.samples.flatMap((x) => {
    if (x.state === "queued" || x.state === "running" || (x.state === "done" && (!x.verdicts || outcomeOf(x) !== undefined))) return [];
    const why = x.state === "done" ? whyOf(x) : x.why;
    const workflow = rec.cases[x.case]?.workflow;
    return [{ arm: rec.arms[x.arm]!, case: x.case, state: x.state, ...(shown(x) ? { ...(x.run ? { ...(workflow ? { workflow } : {}), run: x.run } : {}), ...(why ? { why } : {}) } : {}) }];
  });
  return {
    id: rec.id,
    at: rec.at,
    ...(rec.ended ? { ended: rec.ended } : {}),
    ...(rec.by ? { by: rec.by } : {}),
    status: rec.status,
    ...(rec.stopped ? { stopped: rec.stopped } : {}),
    ...(rec.claim ? { claim: rec.claim } : {}),
    ...(rec.package ? { package: rec.package } : {}),
    n: rec.n,
    ...(rec.record ? { record: true as const } : {}),
    ...(rec.dataset ? { dataset: rec.dataset } : {}),
    ...(budget ? { budget } : {}),
    arms,
    claims,
    cases,
    failed,
    left,
  };
}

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
   *  included), every turn's together when a case's person answered it. Not
   *  a verdict: read beside one, so a change that passes as often in half
   *  the time shows. */
  ms?: number;
  cost?: number;
}

/** A case as a claim lists it: the `TestCase`'s id, the workflow and its input. */
export interface TestCase extends Case {
  id: string;
}

/** One run the checks judged, as a training loop reads it
 *  (specs/EVAL_SPEC.md §9): what ran, on which branch, from which case,
 *  every claim's verdict, its time and cost, the runs of its work, and,
 *  when asked, each agent turn those runs recorded. A trainer's reward is
 *  its own function of `verdicts`; strut holds none. */
export interface SampleRow {
  /** The run judged: its work's root. */
  run: string;
  workflow: string;
  status?: string;
  /** The branch it ran on; absent: main. */
  branch?: string;
  /** A trial's: the case it ran, whole while the case is still kept, else its id. */
  case?: TestCase | { id: string };
  trial?: true;
  /** Its newest verdict, epoch seconds. */
  at?: number;
  /** How long it took (ms) and what its model calls cost ($), from its summary. */
  ms?: number;
  cost?: number;
  /** One per claim a check judged it on (an open question is none). */
  verdicts: Array<{ claim: string; text: string; check: string; supports: boolean; content?: string }>;
  /** Every run of its work, the root first (src/work.ts). */
  runs: RunRef[];
  /** A case with a person (`Case.person`): what their stand-in said, one
   *  message a turn, in order; each is that turn's input. Absent: nobody
   *  answered. Its `ms` and `cost` are then every turn's together. */
  said?: string[];
  /** Each agent turn those runs recorded (`step.end.messages`: the system
   *  prompt, the task and every message after), with `transcripts`. */
  transcripts?: Array<RunRef & { step: string; messages: unknown[] }>;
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

/** A case a test runs, in a line: what the test step answers with. */
export interface TestCaseRun {
  id: string;
  /** Absent for a hidden task (`TrialView`), but to who may read it. */
  request?: string;
}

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
  /** A test of a tree (`root`): every rule under it that judged its runs —
   *  the pages' own checks, not only the root's (`samples` are keyed by them). */
  claims?: Array<{ id: string; text: string; concept?: string }>;
  /** One of the two is live now (or chained off unmodified main), so it can be run again and the other used. */
  live: boolean;
  /** Which side is the wording the test tried, the other being what it was
   *  tried against: `change` until it is used, then `page`. A rewording is
   *  drawn in that order. */
  tried: "page" | "change";
}

/** A batch's error line for a hidden task's sample (`TrialView`), whose own words only who may read it sees. */
const HIDDEN_FAILED = "a hidden task's run failed";

/** What is running: samples started and not yet judged. */
export interface Batch {
  id: string;
  /** The Concept its claim is on; absent for a claim on a workflow or a step. */
  concept?: string;
  /** The test it runs, or the claim alone, or a task set's claims (the package). */
  test?: string;
  claim?: string;
  package?: string;
  /** The branch its samples run on (`trial`'s); absent: main. */
  branch?: string;
  /** Its samples keep their model calls (`RunTrial.record`). */
  record?: true;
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
  fromGit?: { set: string; checkout?: string; why?: string; repository?: string };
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
  /** The runs of this side, as they finished: a tree's test reads each
   *  check's verdicts by them, since a check under the root counts by its
   *  own page's versions, not the root's. */
  runs?: string[];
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
  /** A chat's page changes (`test({ conversation })`): the chat it tested. */
  conversation?: string;
  /** The cases it runs, by id, when they were picked (`test({ cases })`);
   *  absent, those of its checks that read a changed page. */
  cases?: string[];
  /** The base side then, and the changed side. */
  sides: [TestSideRecord, TestSideRecord];
}

type Fail = { error: string };

/** One sample to run: the case, the claims that judge it, optional branch and routing-miss `root`. */
interface Sampled {
  c: TestCase;
  claims: string[];
  branch?: string;
  root?: string;
  /** A test's sample: the side of its record it runs for. */
  side?: 0 | 1;
  /** A trial's sample: its place in the trial's record (`TrialRecord.samples`). */
  slot?: number;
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
  /** A past job KEPT AS A TEST (src/job-case.ts): its case added to every
   *  check on each of `concepts` (the pages it used: a check that is not
   *  about a run gives no verdict on it), and, with `rule`, a new check on
   *  that page, the job its first case. Runs nothing and spends nothing.
   *  `pages`: on how many checks of each the case now is. */
  keepJob(input: { job: string; concepts: string[]; rule?: { concept: string; text: string } }, caller: StepContext): Promise<{ ok: true; case: string; pages: Array<{ concept: string; checks: number }>; rule?: string } | Fail>;
  /** `cases` replaces the claim's cases whole (absent: it keeps its own);
   *  `fromJobs`: past jobs, each made a case and added (src/job-case.ts).
   *  `openOnly`: the caller reads no sealed claim, and one is refused. */
  setCases(input: { claim: string; cases?: Case[]; fromJobs?: string[]; budgetJob?: string; openOnly?: boolean }): Promise<{ ok: true; cases: TestCase[] } | Fail>;
  /** Generate deduplicated, read-only time-cut `TestCase`s automatically from
   *  open refuted `Evidence` via typed `ClaimsReader` (`includeSealed: false`). */
  generateCases(opts?: GenerateRefutedCasesOptions): Promise<{ ok: true; result: GenerateRefutedCasesResult } | Fail>;
  /** Run a claim's cases `n` times each, as things are. Returns at once. The
   *  claim is on a Concept, a workflow or a step (what a run does), and every
   *  claim each case tests judges every sample, whatever its check's policy.
   *  `budgetJob`: the job whose budget the samples spend — the job of the run
   *  that asked (`ctx.budgetJob`), so an experiment's trials are held to its
   *  budget (src/jobs.ts `budgetUsd`). */
  trial(input: {
    claim?: string;
    /** A task set's cases instead of a claim's: every case of the claims the package's claim sets hold. */
    package?: string;
    n: number;
    root?: string;
    by?: string;
    budgetJob?: string;
    /** A budget of its own, in dollars, on a job made for the trial (`experiment-<id>`): a person's, with no `budgetJob`. */
    budgetUsd?: number;
    branch?: string;
    /** Its arms: a branch each (`main` for main), every case run `n` times on each, the first the one each other is compared with. */
    branches?: string[];
    /** Keep every model call of its samples (`RunTrial.record`), for a dataset (`dataset`). */
    record?: boolean;
  }): Promise<{ ok: true; batch: Batch } | Fail>;
  /** STOP a trial, or a page's test, by its batch's id: no sample still to
   *  come is run, the runs in flight are cancelled and left out of the
   *  counts (`lostOf`), a run already ended is still judged, and it ends
   *  with the verdicts it has. Answers before those runs have ended. `job`:
   *  the job that asks, which stops only what it started; without an id,
   *  everything it has running. `why`: who stopped it, in a line. */
  stop(o: { id?: string; job?: string; why: string }): Promise<{ ok: true; stopped: string[] } | Fail>;
  /** A kept trial (`TrialRecord`, the batch's id), read: verdicts by arm, time, cost, each arm against the first. Null: no such trial. */
  record(id: string, opts?: { includeSealed?: boolean }): Promise<TrialView | null>;
  /** The kept trials, newest first, a line each (at most `limit`, default 50). */
  records(opts?: { limit?: number }): Promise<TrialSummary[]>;
  /** A DATASET from a kept trial that recorded its calls (`record`;
   *  src/datasets.ts): its samples whose checks all passed, each loop of
   *  their work a conversation, what came before a person's last message
   *  never trained, `holdOut` whole samples marked `test`, secrets masked.
   *  `arms` and `cases` pick which samples (absent: all). Written whole to
   *  `datasetFile(id)`, one conversation a line, and noted on the record. */
  dataset(id: string, opts?: { arms?: string[]; cases?: string[]; holdOut?: number; by?: string }): Promise<{ ok: true; dataset: DatasetInfo } | Fail>;
  /** Where the trial's dataset is, once one was built; null: none. */
  datasetFile(id: string): Promise<string | null>;
  /** The task sets here: each package whose claim sets hold claims, with how many claims and cases. */
  taskSets(): Promise<Array<{ package: string; claims: number; cases: number; workflows: string[] }>>;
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
    /** A chat's page changes, its cards waiting or accepted (Jamie's "Test
     *  these changes"): the pages without them against the pages with them. */
    conversation?: string;
    /** The cases to run, by id, from those its checks hold: this test's
     *  alone, the checks keep theirs. Absent: those that read a changed page. */
    cases?: string[];
    n: number;
    by?: string;
    budgetJob?: string;
    /** The caller reads no hidden task: one it runs is answered by its id alone. */
    openOnly?: boolean;
  }): Promise<{ ok: true; test: string; batch: Batch; cases: TestCaseRun[]; skipped?: number } | Fail>;
  /** Apply a test's other side onto main. For a multi-Concept test: the
   *  graph's Concepts change in one transaction (all or none); a Concept from
   *  git becomes a proposal into its checkout, made first — and the whole
   *  call is refused before any write when one has no writable checkout. */
  use(input: { test: string; by?: string; proposer?: Proposal["by"] }): Promise<{ ok: true; landed?: true; proposed?: ProposedCheckout; proposals?: ProposedCheckout[] } | Fail>;
  /** A trial run's message, reply, and retained artifact files (if any); null when the run was no trial.
   *  One of a hidden task (`hiddenRun`, src/runs.ts) only with `includeSealed`: refused without. */
  sample(input: { workflow: string; run: string }, opts?: { includeSealed?: boolean }): Promise<{ status: string; input: unknown; output?: unknown; error?: string; files?: string[] } | null>;
  /** The runs of `workflow` the checks judged, newest first, a row each
   *  (`SampleRow`): `limit` runs a page (1–200, default 50; `next` pages past
   *  the last), only those on `branch` (`main`: on none) when given, sealed
   *  claims' verdicts with `includeSealed`, each agent turn with
   *  `transcripts`. A page may hold fewer rows than `limit` when `branch`
   *  leaves some out: follow `next` until there is none. */
  samples(workflow: string, opts?: { before?: string; limit?: number; branch?: string; includeSealed?: boolean; transcripts?: boolean }): Promise<{ samples: SampleRow[]; next?: string }>;
  /** The claims and cases a seeded Concept's file carries, recorded, so the Concept's checks match its file: a sentence
   *  the file no longer carries is retired, when `speaker` wrote it (never a person's or the dream's); a new one is
   *  written with the checks it names, or the standard check; cases are only added. `speaker` is strut for its own
   *  Concepts, a package's name for its. What was not recorded, a line each. */
  seed(pages: ReadonlyArray<{ name: string; claims: PageClaim[] }>, speaker: string): Promise<string[]>;
  /** A package's CLAIM SETS (`claims/<path>.yaml`, a task set; src/packages/format.ts), recorded at its install:
   *  each claim about the set's workflow, by the package and sealed when the set says so, its checks as the
   *  file has them (`applyPackageClaims` with `sets`), and its cases those of every set that holds it, whole.
   *  What the package said about a workflow it does not ship that no set says now is retired, so no sets (an
   *  uninstall) retires all of it. What was not recorded, a line each. */
  claimSets(sets: readonly ClaimSet[], speaker: string): Promise<string[]>;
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

export interface TrialsDeps {
  dataDir: string;
  /** The backend, unscoped: main is its own namespace. */
  graph: GraphBackend;
  claims: ClaimsAuthoring;
  /** The pass over a sample's run: `subjects`, what it observed that carries claims, says whether it opened the page. */
  verifier: { verifyRun(key: string, runId: string, opts?: { root?: string; services?: unknown }): Promise<{ skipped?: string; reason?: string; subjects?: readonly SubjectRef[]; checks?: readonly VerifiedCheck[] }> };
  /** `getRunEvents`: what a past job's first turn was launched with, to make a case of it,
   *  and the pages each trial run read, which its case learns. */
  store: Pick<RunStore, "getRunSummary"> & Partial<Pick<RunStore, "getRunEvents" | "getRunStart" | "modelCalls">>;
  /** The deployment's secret values, masked in every dataset built here (src/datasets.ts). */
  secretValues?: () => Promise<string[]>;
  branches?: BranchesCapability;
  sources?: ConceptSources;
  /** The pages strut ships, from their files: what a run reads where no graph
   *  holds the page (`ctx.services.conceptFiles`). */
  conceptFiles?: ConceptFiles | undefined;
  /** `git` and `settle`: an accepted card's page as it was before it, for a
   *  test of a chat's page changes (`test({ conversation })`). */
  history?: { touch(t: { cause: string; actor?: string }): void; git?(args: string[]): Promise<string>; settle?(): Promise<void> };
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
   *  `budgetJob`: spending that job's budget; `params`: param overrides;
   *  `signal`: aborted, the run is cancelled. */
  run(workflow: string, input: unknown, o: { actor?: string; branch?: string; trial: RunTrial; job?: string; budgetJob?: string; params?: Record<string, unknown>; signal?: AbortSignal }): Promise<RunResult>;
  /** A case with `start` runs FRESH (specs/EVAL_SPEC.md §3): each sample in
   *  a throwaway strut holding what it starts from and the case's workflow
   *  as this server runs it (and those it reaches), made for it alone. Its
   *  `run` keeps the run here (its work's runs, their causes and its job's
   *  directory), its checks run there with its `services`, and `close`
   *  drops it once the sample is judged. On a `branch`, the fresh strut reads
   *  the branch's changed pages and its runs get its params; its kept runs
   *  say the branch. Without it such a case is not run. */
  fresh?(c: { workflow: string; start: CaseStart; person?: CasePerson; branch?: string }, o: { actor?: string }): Promise<{ run: TrialsDeps["run"]; services: unknown; close(): Promise<void> }>;
  /** The stand-in for a case's person (`Case.person`, specs/EVAL_SPEC.md
   *  §3): what they say to the latest reply in `thread`, or null when they
   *  say nothing. It runs here, on main: never in a sample's fresh strut or
   *  on its branch, so every candidate answers to the same person. Without
   *  it a case with a person is not run. */
  person?(p: { knows: string; thread: string }, o: { actor?: string; budgetJob?: string }): Promise<string | null>;
  /** Put a budget on a job made for a trial (`trial({ budgetUsd })`): a person's yes to its spending (src/jobs.ts `setJobBudget`). Without it a trial takes no budget of its own. */
  setBudget?(job: string, usd: number): Promise<void>;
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
/** The cards a chat changes pages with (`test({ conversation })`). */
const CHAT_PAGE_STEPS = ["knowledge/edit-page", "knowledge/add-page"] as const;

/** The most times a case's person answers a sample, when the case does not say (`CasePerson.turns`). */
export const PERSON_TURNS = 3;

/** One turn of a sample with a person: the run's reply (its output, or
 *  its error), and what the person said back, if they did. */
export interface PersonTurn {
  reply: unknown;
  error?: string;
  said?: string;
}

/** Pure: the conversation of a sample with a person, as its stand-in reads
 *  it: what was asked (the case's `prompt`, else its input), then each
 *  reply (a job's `text` and what it `ask`s, else the output as JSON) and
 *  what the person answered. */
export function personThread(input: Record<string, unknown>, turns: readonly PersonTurn[]): string {
  const asked = typeof input["prompt"] === "string" ? input["prompt"] : JSON.stringify(input);
  const replyOf = (t: PersonTurn): string => {
    if (t.error) return `The turn failed: ${t.error}`;
    const o = t.reply as { text?: unknown; ask?: { message?: unknown } } | null | undefined;
    if (o && typeof o === "object" && typeof o.text === "string") {
      const ask = typeof o.ask?.message === "string" && o.ask.message.trim() ? `\n\nIt asks you: ${o.ask.message.trim()}` : "";
      return `${o.text.trim()}${ask}`;
    }
    return typeof t.reply === "string" ? t.reply : JSON.stringify(t.reply ?? null);
  };
  const parts = [`YOU ASKED:\n${asked.trim()}`];
  for (const t of turns) {
    parts.push(`THE REPLY:\n${replyOf(t)}`);
    if (t.said) parts.push(`YOU ANSWERED:\n${t.said}`);
  }
  return parts.join("\n\n");
}

/** The share of a job's budget its trials and tests never start a sample
 *  into: the job's, to report what they showed (`spentOut`). */
const REPORT_SHARE = 0.1;
/** A case's `TestCase` id. */
const caseIdOf = (c: Case): string => testCaseId(c.workflow, c.input, c.params, c.cut, c.start, c.person);
/** A case in a line, for the node's name: its `prompt` (a past job's case
 *  carries its kind and repositories beside it), else its one string, else
 *  its input as JSON. */
const labelOf = (c: Case): string => {
  const strings = Object.values(c.input).filter((v): v is string => typeof v === "string" && !!v.trim());
  const prompt = typeof c.input["prompt"] === "string" && c.input["prompt"].trim() ? (c.input["prompt"] as string) : undefined;
  const line = (prompt ?? (strings.length === 1 ? strings[0]! : JSON.stringify(c.input))).replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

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

/** Pure: why cases cannot test a claim about `subjects`, or null when they
 *  can. Cases test what a run does — a Concept it reads, a workflow or a
 *  step it runs (specs/EVAL_SPEC.md §2). An app, a node and a job are things
 *  that exist, checked on themselves (an app's journeys, a job's own work),
 *  never by fresh runs. */
export function caseRefusal(claim: string, subjects: readonly SubjectRef[]): string | null {
  if (!subjects.length) return `no claim "${claim}"`;
  const other = subjects.find((s) => s.kind !== "concept" && s.kind !== "workflow" && s.kind !== "step");
  if (!other) return null;
  const a = other.kind === "app" ? "an" : "a";
  return `claim "${claim}" is about the ${other.kind} "${subjectName(other)}": cases test a claim on what a run does (a Concept, a workflow, a step); ${a} ${other.kind}'s claims are checked on the ${other.kind} itself`;
}

/** Pure: what a batch left with no verdict, in a line: `missing` of `total`
 *  samples, `unopened` of them because their run never opened the page (or,
 *  with `touched`, never ran that workflow or step), the rest for `why` (the
 *  first error) or, with none, the judge gave none. */
export function unjudgedLine(o: { total: number; missing: number; unopened: number; why?: string; touched?: string }): string {
  const why = o.why && o.why.length > 300 ? `${o.why.slice(0, 300)}…` : o.why;
  const rest = o.missing - o.unopened;
  const parts = [
    ...(o.unopened ? [`${o.unopened === o.missing ? "their runs" : `${o.unopened} of them`} never ${o.touched ? `ran ${o.touched}` : "opened the concept"}`] : []),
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

/** Trial samples in flight at once on this server, across every batch
 *  (`STRUT_TRIAL_CONCURRENCY`: a whole number from 1, default 4). Each
 *  fresh sample is a throwaway strut of its own, so this is what a box's
 *  memory and CPU bound (docs/environment.md). */
export function trialConcurrency(env: Record<string, string | undefined> = bootEnv()): number {
  const raw = env["STRUT_TRIAL_CONCURRENCY"];
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_TRIAL_CONCURRENCY;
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
    // An app it made is kept as its folder, where app/init makes one in a job's directory.
    if (rec["kind"] === "app" && typeof rec["app"] === "string" && /^[A-Za-z0-9._-]+$/.test(rec["app"]) && typeof rec["path"] !== "string") out.push(`apps/${rec["app"]}`);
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
  const concurrency = trialConcurrency(env());
  const limit = pool(concurrency);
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

  // ── Kept trials (`TrialRecord`) ──────────────────────────────────────────
  const runsDir = join(deps.dataDir, "trials", "runs");
  /** The trials running here, by id: what each sample's end writes into. */
  const kept = new Map<string, TrialRecord>();
  const recordWrites = new Map<string, Promise<void>>();
  /** Write a trial's record, one write at a time a trial, each the record as it is then. */
  const saveRecord = (rec: TrialRecord): Promise<void> => {
    const next = (recordWrites.get(rec.id) ?? Promise.resolve()).then(() => writeJson(runsDir, `${rec.id}.json`, rec));
    const done = next.catch((err) => console.warn(`[trials] the record of ${rec.id} was not written: ${errorText(err)}`));
    recordWrites.set(rec.id, done);
    return done;
  };
  /** A trial's record. One that has just ended waits for its last write:
   *  whoever is told "done" finds it done on disk too, with no write to come. */
  const readRecord = async (id: string): Promise<TrialRecord | null> => {
    const live = kept.get(id);
    if (live && live.status !== "running") await recordWrites.get(id);
    if (live) return live;
    const file = fileOf(id);
    return file ? readJson<TrialRecord>(join(runsDir, file)) : null;
  };
  /** A trial with nothing left to come ends; one that was stopped, whatever was. */
  const endTrial = async (rec: TrialRecord): Promise<void> => {
    const toCome = rec.samples.filter((x) => x.state === "queued" || x.state === "running");
    if (rec.stopped) for (const x of toCome) Object.assign(x, { state: "unrun", why: rec.stopped });
    // A sample a drain held stays queued, and the trial running, for the restart to pick up.
    if (rec.stopped || !toCome.length) {
      rec.status = rec.stopped ? "stopped" : "done";
      rec.ended = (deps.now?.() ?? new Date()).toISOString();
    }
    await saveRecord(rec);
    kept.delete(rec.id);
  };
  /** A trial's dataset, beside its record: `<dataDir>/trials/datasets/<id>.jsonl`. */
  const datasetsDir = join(deps.dataDir, "trials", "datasets");
  const datasetPath = (id: string) => (fileOf(id) ? join(datasetsDir, `${id}.jsonl`) : null);
  /** A sample's end, into its trial's record: its run, its verdicts (each
   *  claim that judged that run: one check that says no is enough, and a claim
   *  that gave no word is failed by the run's own error), what it took and cost. */
  const noteSample = async (rec: TrialRecord, s: Sampled, o: SampleOutcome): Promise<void> => {
    const slot = rec.samples[s.slot!]!;
    slot.state = o.state;
    if (o.state === "queued") {
      await saveRecord(rec);
      return;
    }
    if (o.run) slot.run = o.run;
    if (o.why) slot.why = o.why;
    if (o.error !== undefined) slot.error = o.error;
    if (o.run) {
      if (o.state === "done") {
        const verdicts: Record<string, boolean> = {};
        for (const claim of s.claims) {
          const mine = (await reader.evidenceFor(claim, undefined, { includeSealed: true })).filter((e) => e.source?.run_id === o.run && typeof e.strength === "number" && e.strength !== 0);
          if (mine.length) verdicts[claim] = mine.every((e) => e.strength! > 0);
          else if (o.error !== undefined) verdicts[claim] = false;
        }
        // Of a run that broke, what its checks could not read is that error again.
        if (o.missed && o.error === undefined) slot.missed = o.missed;
        slot.verdicts = verdicts;
      }
      const spend = await spendOf(s.c.workflow, o.run);
      if (spend.ms !== undefined) slot.ms = spend.ms;
      if (spend.cost !== undefined) slot.cost = spend.cost;
    }
    await saveRecord(rec);
  };

  /** What the checks that failed each of a trial's samples said, by run: a
   *  claim's newest word against that run. A sealed claim's only with `includeSealed`. */
  const saidOf = async (rec: TrialRecord, includeSealed?: boolean): Promise<Map<string, TrialSaid[]>> => {
    const runs = new Map<string, string[]>();
    for (const x of rec.samples.filter(failedSample)) {
      const workflow = rec.cases[x.case]?.workflow;
      if (workflow) runs.set(workflow, [...(runs.get(workflow) ?? []), x.run]);
    }
    const out = new Map<string, TrialSaid[]>();
    for (const [workflow, runIds] of runs) {
      const rows = await reader.evidenceForRuns(workflow, { runIds, limit: runIds.length, ...(includeSealed ? { includeSealed: true } : {}) });
      const at = (e: { observed_at?: number; created_at?: number }) => e.observed_at ?? e.created_at ?? 0;
      for (const e of rows.sort((a, b) => at(b) - at(a))) {
        const run = e.source?.run_id;
        if (!run || !e.content || typeof e.strength !== "number" || e.strength >= 0) continue;
        const said = out.get(run) ?? [];
        if (!said.some((x) => x.claim === e.claim_id)) out.set(run, [...said, { claim: e.claim_id, content: e.content }]);
      }
    }
    return out;
  };

  /** The cases a claim is tested by, first written first, with their `TESTS` edges. */
  const linkedTo = (claim: string) => reader.testCasesFor(claim, { includeSealed: true });
  const caseOfRow = ({ id, workflow, input, params, cut, pages, read, start, person }: Omit<TestCaseRow, "edge_ref_id">): TestCase =>
    ({ id, workflow, input, ...(params ? { params } : {}), ...(cut ? { cut } : {}), ...(pages ? { pages } : {}), ...(read ? { read } : {}), ...(start ? { start } : {}), ...(person ? { person } : {}) });
  const casesOf = async (claim: string): Promise<TestCase[]> => (await linkedTo(claim)).map(caseOfRow);
  /** The turns of a sample's work after its first, each answering the one
   *  before with what the case's person said (`trial.after`), in order;
   *  none for a sample nobody answered. */
  const answeredTurns = async (workflow: string, run: string): Promise<Array<RunRef & { said: string }>> => {
    const getRunStart = deps.store.getRunStart?.bind(deps.store);
    if (!getRunStart) return [];
    const out: Array<RunRef & { said: string }> = [];
    for (const m of (await membersOf(deps.dataDir, { workflow, runId: run }).catch(() => [] as RunRef[])).slice(1)) {
      const start = await getRunStart(m.workflow, m.runId).catch(() => null);
      const said = (start?.input as { prompt?: unknown } | undefined)?.prompt;
      if (start?.trial?.after) out.push({ ...m, said: typeof said === "string" ? said : "" });
    }
    return out;
  };
  /** A sample's time and cost: its first turn's summary, plus each turn a
   *  person answered (`answeredTurns`). Its children are in each turn's own. */
  const spendOf = async (workflow: string, run: string): Promise<Pick<Sample, "ms" | "cost">> => {
    const refs = [{ workflow, runId: run }, ...(await answeredTurns(workflow, run))];
    let ms: number | undefined;
    let cost: number | undefined;
    for (const r of refs) {
      const sum = await deps.store.getRunSummary(r.workflow, r.runId).catch(() => null);
      if (!sum) continue;
      if (typeof sum.durationMs === "number") ms = (ms ?? 0) + sum.durationMs;
      cost = (cost ?? 0) + (sum.totals?.cost ?? 0);
    }
    return { ...(ms !== undefined ? { ms } : {}), ...(cost !== undefined ? { cost } : {}) };
  };
  const caseNode = (c: Case) => {
    const p = canonicalParams(c.params);
    return {
      type: TESTCASE_TYPE,
      data: {
        id: caseIdOf(c),
        name: labelOf(c),
        case_workflow: c.workflow,
        case_input: JSON.stringify(c.input),
        ...(p ? { case_params: p } : {}),
        ...(c.cut ? { case_cut: c.cut } : {}),
        ...(c.pages?.length ? { case_pages: JSON.stringify(c.pages) } : {}),
        ...(c.read ? { case_read: JSON.stringify(c.read) } : {}),
        ...(c.start ? { case_start: JSON.stringify(c.start) } : {}),
        ...(c.person ? { case_person: JSON.stringify(c.person) } : {}),
      },
    };
  };
  /** The pages a past job read, on its case: one kept before cases knew
   *  them learns them when the job is kept again (its age stays). */
  const notePages = async (cases: readonly Case[]) => {
    const known = cases.filter((c) => c.pages?.length || c.read);
    if (known.length) await graph.nodes.writeMany(known.map(caseNode), "upsert");
  };
  /**
   * The pages a case's runs read, added to its own: a case written by hand
   * learns them from its first run, so a test after that runs it only when
   * it read a page the test changes; every run adds what it read. One write
   * at a time a case, each reading what the case holds then.
   */
  const pageWrites = new Map<string, Promise<void>>();
  const learnPages = (c: TestCase, workflow: string, run: string): Promise<void> => {
    const getRunEvents = deps.store.getRunEvents?.bind(deps.store);
    if (!getRunEvents) return Promise.resolve();
    const next = (pageWrites.get(c.id) ?? Promise.resolve()).then(async () => {
      const read = runConcepts(await getRunEvents(workflow, run)).filter((x) => !x.peer).map((x) => x.name);
      if (!read.length) return;
      const d = graph.dialect;
      const [row] = await graph.query(
        `MATCH ${d.node("t", TESTCASE_TYPE, { namespace: "$ns", id: "$id" })} RETURN t.case_pages AS pages LIMIT 1`,
        { ns: graph.namespace, id: c.id },
      );
      let have: string[] = [];
      try {
        const parsed: unknown = typeof row?.["pages"] === "string" && row["pages"] ? JSON.parse(row["pages"]) : [];
        if (Array.isArray(parsed)) have = parsed.filter((x): x is string => typeof x === "string");
      } catch {
        // A list that does not read is rebuilt from what the runs read.
      }
      const pages = [...new Set([...have, ...read])];
      if (pages.length === have.length) return;
      await graph.nodes.writeMany([caseNode({ ...c, pages })], "upsert");
    });
    const done = next.catch((err) => console.warn(`[trials] case ${c.id}: the pages its run ${run} read were not kept: ${errorText(err)}`));
    pageWrites.set(c.id, done);
    return done;
  };
  /** Each case written (in the default namespace; the same one again is the node it was)
   *  and linked to the claim; none unlinked. */
  const link = async (claim: string, cases: readonly Case[]) => {
    const row = await reader.getClaim(claim, { includeSealed: true });
    if (!row) throw new Error(`no claim "${claim}"`);
    const have = new Set((await linkedTo(claim)).map((t) => t.id));
    const added = cases.filter((c) => !have.has(caseIdOf(c)));
    if (!added.length) return;
    const written = await graph.nodes.writeMany(added.map(caseNode), "create");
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

  /** What a claim is about, when cases can test it (`caseRefusal`). */
  const caseSubjectsOf = async (claim: string): Promise<{ subjects: SubjectRef[] } | Fail> => {
    const subjects = (await reader.subjectsOf(claim, { includeSealed: true })).map((s) => s.subject);
    const refused = caseRefusal(claim, subjects);
    return refused ? { error: refused } : { subjects };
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
   *  (`budgetSpentMessage`, the runner's own refusal), or down to its last
   *  tenth (`REPORT_SHARE`), which is the job's own: the turn that says what
   *  the samples showed runs under the same budget, and without it the
   *  result would wait for a person to raise the budget. None on file, or
   *  unreadable: undefined, as the runner reads it. */
  const spentOut = async (job: string, batch?: string): Promise<string | undefined> => {
    const b = await deps.budget?.(job).catch(() => undefined);
    if (!b) return undefined;
    if (b.leftUsd <= 0) return budgetSpentMessage(job, b);
    // Runs already under way finish whatever is left (up to `concurrency` of
    // them), so what is kept covers them too, at what a sample has cost so
    // far: a kept trial's, the mean of its ended samples' own costs (the
    // job's sum runs ahead of the samples counted as finished, so it reads
    // high while many end at once).
    const rec = batch ? kept.get(batch) : undefined;
    const spend = batch ? batchSpend.get(batch) : undefined;
    const ended = rec?.samples.filter((x) => x.cost !== undefined && x.state !== "queued" && x.state !== "running") ?? [];
    const each = rec ? (ended.length ? ended.reduce((n, x) => n + x.cost!, 0) / ended.length : 0) : spend?.finished ? Math.max(0, b.spentUsd - spend.start) / spend.finished : 0;
    // A trial with a budget of its own (`experiment-<id>`) has no turn to say what it showed: nothing is kept for one.
    const own = !!rec && rec.budgetJob === `experiment-${rec.id}`;
    if (b.leftUsd < Math.max(own ? 0 : b.usd * REPORT_SHARE, concurrency * each)) {
      return own
        ? `job_budget_kept: job "${job}" has $${b.leftUsd.toFixed(2)} of its $${b.usd} budget left, which the runs under way may spend — a person raises the budget to run more`
        : `job_budget_kept: job "${job}" has $${b.leftUsd.toFixed(2)} of its $${b.usd} budget left, kept for the job to say what its runs showed (the runs under way finish in it) — a person raises the budget to run more`;
    }
    return undefined;
  };
  /** A finished run, on its side of its test's record: one write at a time a test. */
  const sideWrites = new Map<string, Promise<void>>();
  const recordSideRun = (test: string, side: 0 | 1, run: string): Promise<void> => {
    const next = (sideWrites.get(test) ?? Promise.resolve()).then(async () => {
      const rec = await readTest(test);
      if (!rec) return;
      const runs = rec.sides[side].runs ?? [];
      if (runs.includes(run)) return;
      rec.sides[side] = { ...rec.sides[side], runs: [...runs, run] };
      await writeJson(testsDir, `${rec.id}.json`, rec);
    });
    const done = next.catch((err) => console.warn(`[trials] ${test}: a run was not recorded on its side: ${errorText(err)}`));
    sideWrites.set(test, done);
    return done;
  };
  /** Each batch on a job's budget: what the job had spent when it began, and how many samples have finished. */
  const batchSpend = new Map<string, { start: number; finished: number }>();

  const validCases = async (cases: Case[], budgetJob?: string): Promise<string | null> => {
    if (cases.length > CASES_MAX && !(cases.length <= BUDGETED_MAX && (await budgeted(budgetJob)))) {
      return `a claim keeps at most ${CASES_MAX} cases (${BUDGETED_MAX} on a job with budget left)`;
    }
    for (const c of cases) {
      if (!(await deps.hasWorkflow(c.workflow))) return `no workflow "${c.workflow}" here: a case is a workflow and one input to it`;
      // What the person knows is the case's, on this server's graph: work run
      // here could read it, and play to it. Fresh, the work never sees it.
      if (c.person && !c.start) return "a case with a person runs fresh: give it a `start`, so its work cannot read what the person knows";
      if (c.params && Object.keys(c.params).length && deps.validateParams) {
        const widened = await deps.validateParams(c.workflow, c.params);
        if (widened) return `params may not widen what the workflow "${c.workflow}" allows — more tools, or fewer approvals: ${widened}`;
      }
    }
    return null;
  };

  const nOf = async (n: number, budgetJob?: string): Promise<number | null> =>
    Number.isInteger(n) && n >= 1 && (n <= TRIAL_N_MAX || (n <= BUDGETED_MAX && (await budgeted(budgetJob)))) ? n : null;

  /** The cases of a claim one call runs: its NEWEST `CASES_MAX`, or
   *  `BUDGETED_MAX` on a job with budget left — the work the page guides
   *  now, a job kept last week included. A claim a budgeted job gave more
   *  cases keeps them, and a call with no budget runs the newest 20. */
  const casesRun = async (budgetJob?: string) => {
    const cap = (await budgeted(budgetJob)) ? BUDGETED_MAX : CASES_MAX;
    return async (claim: string) => (await casesOf(claim)).slice(-cap);
  };
  /**
   * The cases a test runs. `picked`: those, by id, from every case its
   * checks hold (the test's alone; the checks keep theirs). Else each
   * check's newest that read a page the test changes, `touched`: a past
   * job that read none of them cannot be changed by it. A case that has
   * never said what it read (written by hand, never run) always runs.
   */
  const casesForTest = async (
    claims: ReadonlyArray<{ id: string }>,
    touched: ReadonlySet<string>,
    picked: readonly string[] | undefined,
    budgetJob?: string,
  ): Promise<{ cases: Map<string, TestCase>; skipped: number } | Fail> => {
    const out = new Map<string, TestCase>();
    if (picked?.length) {
      const held = new Map<string, TestCase>();
      for (const c of claims) for (const t of await casesOf(c.id)) held.set(t.id, t);
      for (const id of picked) {
        const t = held.get(id);
        if (!t) return { error: `case "${id}" is not one of this test's checks' cases (knowledge/checks lists each check's, by id)` };
        out.set(id, t);
      }
      return { cases: out, skipped: 0 };
    }
    const casesOfClaim = await casesRun(budgetJob);
    const skipped = new Set<string>();
    for (const c of claims) {
      for (const t of await casesOfClaim(c.id)) {
        if (t.pages?.length && !t.pages.some((p) => touched.has(p))) skipped.add(t.id);
        else out.set(t.id, t);
      }
    }
    for (const id of out.keys()) skipped.delete(id);
    if (!out.size && skipped.size) {
      return { error: `none of the ${skipped.size} cases these checks hold read ${[...touched].map((t) => `"${t}"`).join(" or ")}: keep a job that did, or name the cases to run` };
    }
    return { cases: out, skipped: skipped.size };
  };
  /** The pages a multi-page test changes: each page different on its two
   *  sides, and for one added, taken away or described anew, the page it is
   *  under, whose readers see its pages' names and descriptions. */
  const touchedOf = (a: Record<string, SideSnapshot>, b: Record<string, SideSnapshot>): Set<string> => {
    const out = new Set<string>();
    for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const x = a[name] ?? null;
      const y = b[name] ?? null;
      if (JSON.stringify(x) === JSON.stringify(y)) continue;
      out.add(name);
      const parent = x?.parent ?? y?.parent;
      if (parent && (!x || !y || (x.description ?? "") !== (y.description ?? ""))) out.add(parent);
    }
    return out;
  };
  /** The hidden tasks among these cases (`TrialView`). */
  const hiddenOf = async (ids: readonly string[]): Promise<Set<string>> => {
    const open = await reader.openTestCases(ids);
    return new Set(ids.filter((id) => !open.has(id)));
  };
  const casesAnswer = async (cases: Map<string, TestCase>, skipped: number, openOnly?: boolean) => {
    const hidden = openOnly ? await hiddenOf([...cases.keys()]) : new Set<string>();
    return {
      cases: [...cases.values()].map((c) => ({ id: c.id, ...(hidden.has(c.id) ? {} : { request: labelOf(c) }) })),
      ...(skipped ? { skipped } : {}),
    };
  };
  /** A test's picked cases, kept on its record so running it again runs them. */
  const keepPicked = async (rec: TestRecord, picked: readonly string[] | undefined) => {
    if (!picked?.length || JSON.stringify(rec.cases) === JSON.stringify(picked)) return;
    rec.cases = [...picked];
    await writeJson(testsDir, `${rec.id}.json`, rec);
  };
  /** How many cases a claim keeps when one is added to it: `CASES_MAX`, or
   *  `BUDGETED_MAX` on a call with budget or for a claim a budgeted job
   *  already gave more. Past it the oldest go (`setCases` adding,
   *  `keepJob`), so a claim keeps its newest. */
  const keptMax = (count: number, budget: boolean) => (budget || count > CASES_MAX ? BUDGETED_MAX : CASES_MAX);

  /**
   * A CHAT'S PAGE CHANGES as one test's two sides (Jamie's "Test these
   * changes"): its page cards (knowledge/edit-page, knowledge/add-page, made
   * in its turns or by the jobs it started), waiting or accepted, in the
   * order they were made. `base`: each page an ACCEPTED card changed, as it
   * was just before the first of them, read from the history (an accepted
   * card is one commit, `proposal <id>`); a page not there yet is null.
   * `changes`: each page the chat touched with every card in, the waiting
   * ones' edits applied to it as they would apply. So cards still waiting
   * test against the pages now, cards accepted against the pages before
   * them, and a mix both, each side on a branch of its own.
   */
  const chatChanges = async (conversation: string): Promise<{ changes: ConceptChange[]; base: Map<string, SideSnapshot> } | Fail> => {
    const ofChat = (p: Proposal) => p.by.session === conversation || p.by.conversation === conversation;
    const cards = (await Promise.all(CHAT_PAGE_STEPS.map((step) => listProposals(proposalsRoot(deps.dataDir), { step }))))
      .flat()
      .filter((p) => ofChat(p) && (p.status === "pending" || p.status === "applied"))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (!cards.length) return { error: `the chat "${conversation}" has no page change waiting or accepted` };
    const nameOf = async (ref: string | undefined): Promise<string | undefined> => {
      if (!ref) return undefined;
      const [row] = await graph.query(`MATCH ${graph.dialect.node("p", CONCEPT, { namespace: "$ns" })} WHERE p.ref_id = $ref RETURN p.name AS name LIMIT 1`, { ns: graph.namespace, ref });
      return typeof row?.["name"] === "string" ? row["name"] : undefined;
    };
    const pageNow = async (name: string): Promise<SideSnapshot> => {
      const node = await conceptIn(graph.namespace, name);
      if (!node) return null;
      const parent = await parentNameOf(graph.namespace, node.ref_id);
      return { docs: node.docs, ...(node.description ? { description: node.description } : {}), ...(parent ? { parent } : {}) };
    };
    const fileSnapshot = (file: string, text: string | null): { name?: string; snap: SideSnapshot } => {
      if (text === null) return { snap: null };
      const c = parseConceptFile(file, text, "");
      return { name: c.name, snap: { docs: c.docs ?? "", ...(c.description ? { description: c.description } : {}), ...(c.parents[0] ? { parent: c.parents[0] } : {}) } };
    };
    const base = new Map<string, SideSnapshot>();
    const withAll = new Map<string, SideSnapshot>();
    const git = deps.history?.git?.bind(deps.history);
    if (cards.some((p) => p.status === "applied")) {
      if (!git) return { error: "this server keeps no history, so the pages as they were before the chat's accepted cards are not known" };
      await deps.history?.settle?.();
    }
    for (const p of cards) {
      if (p.status === "applied") {
        // The history's own branch: `main`, a commit per write it heard.
        const commit = (await git!(["log", "-1", "--format=%H", `--grep=^proposal ${p.id}$`, "main"]).catch(() => "")).trim();
        if (!commit) return { error: `the history has no record of the accepted card ${p.id}` };
        const files = (await git!(["show", "--name-only", "--format=", commit])).split("\n").filter((f) => /^concepts\/[^/]+\.md$/.test(f));
        for (const path of files) {
          const file = path.slice("concepts/".length);
          const show = (at: string) => git!(["show", `${at}:${path}`]).catch(() => null);
          const before = fileSnapshot(file, await show(`${commit}^`));
          const after = fileSnapshot(file, await show(commit));
          const name = after.name ?? before.name;
          if (!name) continue;
          if (!base.has(name)) base.set(name, before.snap);
          if (!withAll.has(name)) withAll.set(name, await pageNow(name));
        }
        continue;
      }
      if (p.step === "knowledge/add-page") {
        // A new page under a parent: the triplet's target, made inline.
        const input = p.input as { source_ref_id?: string; target_ref_id?: string; target_data?: Record<string, unknown> };
        const data = input.target_data ?? {};
        const name = typeof data["name"] === "string" ? data["name"].trim() : "";
        if (!name || input.target_ref_id) return { error: `card ${p.id} puts an existing page under another, which a test cannot try` };
        const parent = await nameOf(input.source_ref_id);
        withAll.set(name, { docs: typeof data["docs"] === "string" ? data["docs"] : "", ...(typeof data["description"] === "string" ? { description: data["description"] } : {}), ...(parent ? { parent } : {}) });
        continue;
      }
      const input = p.input as { ref_id?: string; node_data?: Record<string, unknown>; edits?: TextEdit[] };
      const name = await nameOf(input.ref_id);
      if (!name) return { error: `card ${p.id} changes a page that is not here` };
      const current = withAll.has(name) ? withAll.get(name)! : await pageNow(name);
      if (!current) return { error: `card ${p.id} changes "${name}", which a card before it took away` };
      let edited: Record<string, string> = {};
      try {
        if (input.edits?.length) edited = applyTextEdits({ docs: current.docs, ...(current.description !== undefined ? { description: current.description } : {}) }, input.edits);
      } catch (err) {
        return { error: `card ${p.id} no longer applies to "${name}": ${errorText(err)}` };
      }
      const description = typeof input.node_data?.["description"] === "string" ? (input.node_data["description"] as string) : (edited["description"] ?? current.description);
      withAll.set(name, { ...current, docs: edited["docs"] ?? current.docs, ...(description !== undefined ? { description } : {}) });
    }
    const changes: ConceptChange[] = [...withAll].map(([concept, s]) =>
      s ? { concept, docs: s.docs, ...(s.description !== undefined ? { description: s.description } : {}), ...(s.parent ? { parent: s.parent } : {}) } : { concept, docs: null },
    );
    return { changes, base };
  };

  /** Who started each batch: whose run each sample is. Never on what a page is shown. */
  const actors = new Map<string, string>();
  /** What stops each batch running here (`stop`): aborted with who stopped it. */
  const stops = new Map<string, AbortController>();
  /** The job whose budget each batch's samples spend: the asking run's (`trial`'s `budgetJob`). */
  const budgets = new Map<string, string>();
  /** Each batch's samples as they ran: the claims judging it, the run and its case, to see which
   *  were judged; `opened` whether the run's work opened the page (or ran the workflow or step
   *  the claim is on), when its verify pass could say. */
  const ran = new Map<string, Array<{ claims: string[]; run: string; case: string; opened?: boolean }>>();
  /** What a batch's runs must touch to be judged: its claim's workflow or step
   *  (`trial` of a claim not on a Concept). A batch on a Concept reads `concept`. */
  const touches = new Map<string, SubjectRef[]>();
  /** What the last batch on a page left unjudged, in a line, and the runs of each case that
   *  never opened the page (`ChecksView.problem`, `unopened`). */
  const problems = new Map<string, { line: string; sealedLine: string; unopened?: Record<string, number> }>();
  /** What a batch's hidden tasks' errors said, by batch: its `errors`, which a job reads too, say HIDDEN_FAILED. */
  const hiddenErrors = new Map<string, string[]>();
  /** The deliverables' bytes each batch's samples kept (`sampleRun`). */
  const retained = new Map<string, number>();

  /** The pages a batch is about: a test's own and those it changes, and those
   *  the `open` claims judging it are on. A past job's case sees them whenever
   *  they were made, since they are what it tests (`RunTrial.pages`). Never a
   *  sealed claim's page: the list is in the run's log. */
  const pagesTested = async (batch: Batch, open: readonly string[]): Promise<string[]> => {
    const rec = batch.test ? await readTest(batch.test) : null;
    const on = (await Promise.all(open.map(conceptOf))).filter((n) => n !== null);
    return [...new Set([...(rec && batch.concept ? [batch.concept] : []), ...on, ...(rec?.sides ?? []).flatMap((x) => Object.keys(x.changes ?? {}))])];
  };

  /** The first of `names` a run can read nowhere, neither in the graph (its
   *  `branch`'s pages, on one; those of then, with a `cut`) nor as a page strut ships. */
  const unreadable = async (names: readonly string[], branch: string | undefined, cut?: string): Promise<string | undefined> => {
    const d = graph.dialect;
    const then = cutSql(graph.kind, graphCutOf({ ...(cut ? { cut } : {}) }));
    const where = branch ? "p.namespace = $ns" : `NOT coalesce(p.namespace, '') STARTS WITH '${BRANCH_NAMESPACE_PREFIX}'`;
    const rows = names.length
      ? await graph.query(`MATCH ${d.node("p", CONCEPT)} WHERE p.name IN $names AND ${where} AND ${d.live("p")} RETURN DISTINCT p.name AS name, (true${then.node("p")}) AS seen`, { names, ...(branch ? { ns: branchNamespace(branch) } : {}), ...then.params })
      : [];
    const seen = new Set(rows.filter((r) => r["seen"]).map((r) => r["name"]));
    const held = new Set(rows.map((r) => r["name"]));
    for (const name of names) if (!seen.has(name) && (held.has(name) || !(await deps.conceptFiles?.get(name)))) return name;
    return undefined;
  };

  /** One sample: the case run as a trial (a job's case as a job of its own), judged,
   *  deliverables retained into `artifacts/<runId>/`, then its job closed. */
  const sampleRun = async (batch: Batch, s: Sampled): Promise<SampleOutcome> => {
    // A batch on a job's budget starts nothing once that budget is spent:
    // the runner would refuse each sample, and still leave a run of it.
    const budgetJob = budgets.get(batch.id);
    let hidden = false;
    const note = (why: string) => {
      if (hidden) hiddenErrors.set(batch.id, [...(hiddenErrors.get(batch.id) ?? []), why]);
      batch.errors.push(hidden ? HIDDEN_FAILED : why);
    };
    const notRun = (why: string): SampleOutcome => {
      if (!(hidden ? (hiddenErrors.get(batch.id) ?? []) : batch.errors).includes(why)) note(why);
      batch.done++;
      return { state: "unrun", why };
    };
    const spent = budgetJob ? await spentOut(budgetJob, batch.id) : undefined;
    if (spent) return notRun(spent);
    if (s.c.start && !deps.fresh) return notRun("this server runs no case fresh (`start`)");
    if (s.c.person?.knows && !deps.person) return notRun("this server has no stand-in for a case's person");
    const job = deps.jobs?.workflows.includes(s.c.workflow) ? trialJobId(batch.id) : undefined;
    let open: string[];
    let pages: string[] | undefined;
    try {
      // The run's log names the open claims alone, and their pages: what the
      // solver can read never says which sealed claims judge it (the verifier
      // finds those from the case, src/verify.ts `trialClaimsOf`).
      const known = new Set(await reader.claimsOfTestCase(s.c.id));
      open = s.claims.filter((c) => known.has(c));
      hidden = !open.length;
      if (s.c.cut) {
        // Its instructions are today's: the pages the test is about, and those
        // the job's own turn read. Without one of those it would run with no
        // word that its rules are gone, so it is not run.
        const about = await pagesTested(batch, open);
        const read = s.c.read ?? [];
        const others = (names: readonly string[]) => names.filter((p) => !about.includes(p));
        const missing = await unreadable(others(read), s.branch);
        if (missing) return notRun(`the job read the page "${missing}", which is no longer here: a run without it would not be that job again`);
        // One kept before `read` was: its `pages` hold what the job wrote too, so none is shown it as it is now.
        const unsure = s.c.read ? undefined : await unreadable(others(s.c.pages ?? []), s.branch, s.c.cut);
        if (unsure) return notRun(`this test does not say which pages the job read, and "${unsure}" may be one that was made since: keep the job as a test again`);
        pages = [...new Set([...about, ...read])];
      }
    } catch (err) {
      return notRun(errorText(err));
    }
    const signal = stops.get(batch.id)!.signal;
    if (signal.aborted) return notRun(String(signal.reason));
    let runId: string | undefined;
    let output: unknown;
    let fresh: Awaited<ReturnType<NonNullable<TrialsDeps["fresh"]>>> | undefined;
    let outcome: SampleOutcome = { state: "done" };
    let judged = false;
    // A turn that did not end well: the work's own error fails the sample; one parked never ended.
    const broke = (res: Pick<RunResult, "status" | "error">) => {
      if (res.status === "success") return;
      const why = res.error?.message ?? `the run ended ${res.status}`;
      note(why);
      outcome[res.status === "error" ? "error" : "why"] = why.slice(0, 300);
    };
    try {
      // Nor does a sealed claim's trial log its root, that claim's page or one
      // above it: the verifier is handed it, below.
      const logsRoot = !!s.root && (!!batch.test || !batch.claim || open.includes(batch.claim));
      // A fresh case's sample runs in a strut of its own (`deps.fresh`).
      if (s.c.start) fresh = await deps.fresh!({ workflow: s.c.workflow, start: s.c.start, ...(s.c.person ? { person: s.c.person } : {}), ...(s.branch ? { branch: s.branch } : {}) }, actors.get(batch.id) ? { actor: actors.get(batch.id)! } : {});
      const runner = fresh ?? deps;
      const actor = actors.get(batch.id);
      const trial: RunTrial = { case: s.c.id, claims: open, ...(logsRoot ? { root: s.root! } : {}), ...(s.c.cut ? { cut: s.c.cut, pages: pages! } : {}), ...(batch.record ? { record: true as const } : {}) };
      const turn = (input: unknown, after?: string) =>
        runner.run(s.c.workflow, input, {
          ...(actor ? { actor } : {}),
          ...(s.branch ? { branch: s.branch } : {}),
          trial: after ? { ...trial, after } : trial,
          ...(s.c.params ? { params: s.c.params } : {}),
          ...(job ? { job } : {}),
          ...(budgetJob ? { budgetJob } : {}),
          signal,
        });
      const res = await turn(s.c.input);
      runId = res.runId;
      output = res.output;
      broke(res);
      // A run the provider or the budget cut off says nothing of the work:
      // it is left out, never judged as a failure.
      let cut = lostOf(res);
      // A case with a person who knows what they want: after each turn its
      // stand-in reads the conversation and answers, and the answer is the
      // next turn's message (the job's own session goes on), until they say
      // nothing or have answered `turns` times. Each turn belongs to the first
      // one's work (`trial.after`), which the checks then judge whole.
      const knows = s.c.person?.knows;
      if (s.c.person && knows && !cut) {
        const turns: PersonTurn[] = [{ reply: res.output, ...(res.status !== "success" ? { error: res.error?.message ?? res.status } : {}) }];
        let last = res;
        for (let n = 0; n < (s.c.person.turns ?? PERSON_TURNS) && last.status === "success"; n++) {
          const said = await deps.person!({ knows, thread: personThread(s.c.input, turns) }, { ...(actor ? { actor } : {}), ...(budgetJob ? { budgetJob } : {}) });
          if (!said) break;
          turns.at(-1)!.said = said;
          last = await turn({ ...s.c.input, prompt: said }, last.runId);
          turns.push({ reply: last.output, ...(last.status !== "success" ? { error: last.error?.message ?? last.status } : {}) });
          broke(last);
          cut = lostOf(last);
        }
        output = last.output;
      }
      if (cut) {
        outcome = cut;
        return { ...cut, run: res.runId };
      }
      const sample: { claims: string[]; run: string; case: string; opened?: boolean } = { claims: s.claims, run: res.runId, case: s.c.id };
      ran.get(batch.id)?.push(sample);
      const pass = await deps.verifier.verifyRun(s.c.workflow, res.runId, { ...(s.root && !logsRoot ? { root: s.root } : {}), ...(fresh ? { services: fresh.services } : {}) });
      judged = true;
      // Its verdicts are read off the graph; a check that could not run says why
      // only here (one its policy skipped, or with nothing to say of this run, is
      // not one, nor is a template's later stage, `stage:<name>`).
      const missed = (pass.checks ?? []).flatMap(({ claimId, checkId, lastVerify: v }) =>
        s.claims.includes(claimId) && !checkId.startsWith("stage:") && "skipped" in v && v.skipped !== "policy" && !v.silent ? [{ claim: claimId, content: v.reason ?? v.skipped }] : [],
      );
      if (missed.length) outcome.missed = missed;
      if (pass.skipped) outcome.why ??= pass.reason ?? pass.skipped;
      if (batch.test && s.side !== undefined) await recordSideRun(batch.test, s.side, res.runId);
      await learnPages(s.c, s.c.workflow, res.runId);
      // A run that ended well and whose pass observed no such page (or workflow,
      // or step) never touched it: nothing judged it there.
      const wanted: SubjectRef[] = batch.concept ? [{ kind: "concept", name: batch.concept }] : (touches.get(batch.id) ?? []);
      if (res.status === "success" && !pass.skipped && pass.subjects) sample.opened = pass.subjects.some((x) => wanted.some((w) => w.kind === x.kind && subjectName(w) === subjectName(x)));
    } catch (err) {
      note(errorText(err));
      // Nothing ran: the server is draining (a restart runs it), or what it
      // runs on failed (a fresh strut that would not start), not the work.
      if (runId && !judged) outcome.why ??= errorText(err).slice(0, 300);
      if (!runId) outcome = errorText(err).includes(DRAINING) ? { state: "queued", why: errorText(err) } : { state: "lost", why: `it never ran: ${errorText(err)}` };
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
      await fresh?.close().catch((err) => console.warn(`[trials] ${batch.id}: the sample's fresh strut was not dropped: ${errorText(err)}`));
      const spend = batchSpend.get(batch.id);
      if (spend && runId) spend.finished++;
      batch.done++;
    }
    return runId ? { ...outcome, run: runId } : outcome;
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

  const start = async (batch: Batch, from: { by?: string; budgetJob?: string }, samples: Sampled[], after?: () => Promise<void>) => {
    await markEval(from.budgetJob);
    batch.total = samples.length;
    const rec = kept.get(batch.id);
    const halt = new AbortController();
    if (rec?.stopped) halt.abort(rec.stopped);
    stops.set(batch.id, halt);
    batches.set(batch.id, batch);
    ran.set(batch.id, []);
    if (batch.concept) problems.delete(batch.concept);
    if (from.by) actors.set(batch.id, from.by);
    if (from.budgetJob) {
      const b = await deps.budget?.(from.budgetJob).catch(() => undefined);
      if (b) batchSpend.set(batch.id, { start: b.spentUsd, finished: 0 });
    }
    if (from.budgetJob) budgets.set(batch.id, from.budgetJob);
    // A trial's record hears each sample's end, as it comes.
    const each = async (s: Sampled) => {
      if (rec && s.slot !== undefined) rec.samples[s.slot]!.state = "running";
      const o = await sampleRun(batch, s);
      if (rec && s.slot !== undefined) await noteSample(rec, s, o).catch((err) => console.warn(`[trials] ${batch.id}: sample ${s.slot} was not recorded: ${errorText(err)}`));
    };
    // Stopped, it ends with the samples under way: one still in line, maybe
    // behind another trial's, never starts and is not waited for.
    const underWay: Promise<void>[] = [];
    const all = samples.map((s) =>
      limit(async () => {
        if (halt.signal.aborted) return;
        const one = each(s);
        underWay.push(one);
        await one;
      }),
    );
    const stopped = new Promise<void>((go) => (halt.signal.aborted ? go() : halt.signal.addEventListener("abort", () => go())));
    void Promise.race([Promise.all(all), stopped.then(() => Promise.all(underWay))])
      .then(() => after?.())
      .then(() => (rec ? endTrial(rec) : undefined))
      .then(() => unjudged(batch))
      .catch((err) => console.error(`[trials] ${batch.id}:`, err))
      .finally(() => {
        batches.delete(batch.id);
        stops.delete(batch.id);
        actors.delete(batch.id);
        budgets.delete(batch.id);
        ran.delete(batch.id);
        retained.delete(batch.id);
        touches.delete(batch.id);
        hiddenErrors.delete(batch.id);
      });
  };

  /** A batch that ended with samples no verdict came of says so on the
   *  Concept, until the next one starts; a batch on a workflow's or a step's
   *  claim, in the server's log (its verdicts are read where that subject's
   *  are: `GET /workflows/:name/evidence`). */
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
    const subjects = touches.get(batch.id);
    const lineOf = (why: string | undefined) =>
      unjudgedLine({
        total: batch.total,
        missing,
        unopened: never,
        ...(why ? { why } : {}),
        ...(!batch.concept && subjects?.length ? { touched: subjects.map((s) => `the ${s.kind} "${subjectName(s)}"`).join(" or ") } : {}),
      });
    const why = batch.errors[0];
    const sealedLine = lineOf(why === HIDDEN_FAILED ? (hiddenErrors.get(batch.id)?.[0] ?? why) : why);
    if (batch.concept) problems.set(batch.concept, { line: lineOf(why), sealedLine, ...(never ? { unopened } : {}) });
    console.warn(`[trials] ${batch.concept ?? `claim ${batch.claim}`}: ${sealedLine}`);
  };

  const dropBranch = async (name: string) => {
    if (!deps.branches || !(await deps.branches.get(name))) return;
    await deps.branches.drop(name).catch((err) => console.warn(`[trials] the branch ${name} was not dropped: ${errorText(err)}`));
  };

  /** Run again what a restart cut short of a kept trial: each sample not
   *  ended, on its arm's branch, judged by the claims its case tests now. */
  const resume = async (rec: TrialRecord) => {
    kept.set(rec.id, rec);
    const open = rec.samples.map((x, slot) => ({ x, slot })).filter(({ x }) => x.state === "queued" || x.state === "running");
    const byId = await reader.testCasesByIds([...new Set(open.map(({ x }) => x.case))]);
    const samples: Sampled[] = [];
    const judges = new Map<string, string[]>();
    for (const { x, slot } of open) {
      const row = byId.get(x.case);
      const branch = rec.arms[x.arm] === "main" ? undefined : rec.arms[x.arm];
      const gone = rec.stopped ?? (!row ? "its case is no longer kept" : branch && !(await deps.branches?.get(branch)) ? `its branch "${branch}" is gone` : undefined);
      if (gone) {
        Object.assign(x, { state: "unrun", why: gone });
        continue;
      }
      x.state = "queued";
      if (!judges.has(x.case)) judges.set(x.case, await claimsOfCase(x.case, rec.claim));
      samples.push({ c: caseOfRow(row!), claims: judges.get(x.case)!, slot, ...(rec.root ? { root: rec.root } : {}), ...(branch ? { branch } : {}) });
    }
    const concept = rec.claim ? ((await conceptOf(rec.claim)) ?? undefined) : undefined;
    const batch: Batch = { id: rec.id, ...(concept ? { concept } : {}), ...(rec.claim ? { claim: rec.claim } : {}), ...(rec.package ? { package: rec.package } : {}), ...(rec.record ? { record: true as const } : {}), total: 0, done: 0, errors: [] };
    if (!concept) touches.set(batch.id, [...new Set(Object.values(rec.cases).map((c) => c.workflow))].map((name) => ({ kind: "workflow" as const, name })));
    await saveRecord(rec);
    console.log(`[trials] the trial ${rec.id}: ${samples.length} sample(s) a restart cut short run again`);
    await start(batch, { ...(rec.by ? { by: rec.by } : {}), ...(rec.budgetJob ? { budgetJob: rec.budgetJob } : {}) }, samples);
  };

  const cap: TrialsCapability = {
    async checks(concept, opts = {}) {
      // Snapshot running batches before reading verdicts so a batch that finishes
      // mid-read cannot report `running: []` alongside pre-completion verdicts.
      const running = [...batches.values()].filter((b) => b.concept === concept).map((b) => ({ ...b, errors: opts.includeSealed ? [...b.errors.filter((e) => e !== HIDDEN_FAILED), ...(hiddenErrors.get(b.id) ?? [])] : [...b.errors] }));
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
      // A tree's test is judged by every check under the root, so its sides
      // read them all: the pages' own, not only this one's.
      const treeTest = tests.some((t) => isMultiTest(t));
      const inTree = treeTest
        ? (await Promise.all((await treeNamesOf(concept)).map(async (n) => (await claimsOn(n, { ...sealed, scope: "tree" })).map((c) => ({ ...c, page: n }))))).flat()
        : [];
      const judged = [...list.map((c) => ({ ...c, page: concept })), ...inTree].filter((c, i, all) => all.findIndex((x) => x.id === c.id) === i);
      const branches = new Set(tests.flatMap((t) => [branchOf(t.id), baseBranchOf(t.id)]));
      // Verdicts by tree: a tree's test compares its sides by them, and such a page's checks count by them.
      const readTree = byTree || tests.some((t) => isMultiTest(t));
      const verdicts = new Map<string, Map<string, Sample[]>>();
      const treeVerdicts = new Map<string, Map<string, Sample[]>>();
      const cases = new Map<string, TestCase[]>();
      await Promise.all(
        judged.map(async (c) => {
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
      // A trial's time and cost, from its runs' summaries (`spendOf`): read
      // once a run, however many claims judged it.
      const spend = new Map<string, Promise<Pick<Sample, "ms" | "cost">>>();
      const spentBy = (workflow: string, run: string) => {
        const k = `${workflow}\n${run}`;
        if (!spend.has(k)) spend.set(k, spendOf(workflow, run).catch(() => ({})));
        return spend.get(k)!;
      };
      // A tree's test reads each check's verdicts on its own page by the runs
      // each side recorded: a check under the root counts by its page's
      // versions, which no side records.
      const byRun = new Map<string, Sample[]>();
      if (treeTest) {
        await Promise.all(
          judged.map(async (c) => byRun.set(c.id, [...(await verdictsOf(c.id, c.page, branches, sealed)).values()].flat())),
        );
      }
      const allSamples = [
        ...[...verdicts.values()].flatMap((m) => [...m.values()].flat()),
        ...[...treeVerdicts.values()].flatMap((m) => [...m.values()].flat()),
        ...[...byRun.values()].flat(),
      ].filter((s) => s.trial && s.workflow);
      await Promise.all(allSamples.map(async (s) => Object.assign(s, await spentBy(s.workflow!, s.run))));
      const problem = problems.get(concept);
      const side = (s: TestSideRecord, multi: boolean): TestSide => ({
        version: s.version,
        docs: s.docs,
        ...(s.treeVersion ? { treeVersion: s.treeVersion } : {}),
        ...(s.changes ? { changes: s.changes } : {}),
        samples: Object.fromEntries(
          (multi ? judged : list).map((c) => [
            c.id,
            multi && s.runs
              ? // The verdicts on the claims each case was run for: a judge that
                // also judged a run on a rule of another page it read leaves no
                // case on it, and would count on one side alone.
                (byRun.get(c.id) ?? []).filter((x) => !!x.case && s.runs!.includes(x.run))
              : multi && s.treeVersion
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
        ...(source ? { fromGit: { set: source.set, ...(source.checkout ? { checkout: source.checkout } : {}), ...(source.why ? { why: source.why } : {}), ...(source.repository ? { repository: source.repository } : {}) } } : {}),
        checks: list.map((c) => ({
          ...claimOf(c),
          cases: cases.get(c.id) ?? [],
          samples: (byTree ? treeVerdicts.get(c.id)?.get(treeVersion!) : verdicts.get(c.id)?.get(page.version)) ?? [],
        })),
        tests: tests.map((t) => {
          const multi = isMultiTest(t);
          const o = orientTest(t, page.version, treeVersion);
          return {
            id: t.id,
            at: t.createdAt,
            ...(t.by ? { by: t.by } : {}),
            ...(t.root ? { root: t.root } : {}),
            ...(t.from ? { from: t.from } : {}),
            ...(t.changes ? { changes: t.changes } : {}),
            ...(multi ? { claims: judged.map((c) => ({ id: c.id, text: c.text, concept: c.page })) } : {}),
            page: side(t.sides[o.page], multi),
            change: side(t.sides[o.page === 0 ? 1 : 0], multi),
            live: o.live,
            tried: o.page === 1 ? "page" : "change",
          };
        }),
        running,
        ...(problem ? { problem: opts.includeSealed ? problem.sealedLine : problem.line, ...(problem.unopened ? { unopened: problem.unopened } : {}) } : {}),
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

    async keepJob({ job, concepts, rule }, caller) {
      const getRunEvents = deps.store.getRunEvents?.bind(deps.store);
      if (!getRunEvents) return { error: "this server cannot read a past job's turns" };
      const made = await caseFromJob({ dataDir: deps.dataDir, getRunEvents }, job);
      if ("error" in made) return { error: made.error };
      const problem = await validCases([made]);
      if (problem) return { error: problem };
      await notePages([made]);
      const opts = sealedCaller(caller) ? { includeSealed: true } : {};
      const pages: Array<{ concept: string; checks: number }> = [];
      // On a check, which keeps its newest cases: one already there stays
      // where it is; a new one goes in, and the oldest past the cap go out
      // (this claim's edge alone: the case, its other claims and every
      // verdict on it stay).
      const keepOn = async (claim: string): Promise<void> => {
        const linked = await linkedTo(claim);
        if (linked.some((t) => t.id === caseIdOf(made))) return;
        const over = linked.length + 1 - keptMax(linked.length, false);
        for (const t of linked.slice(0, Math.max(0, over))) await graph.edges.delete({ ref_id: t.edge_ref_id, edge: CLAIM_EDGES.TESTS });
        await link(claim, [made]);
      };
      for (const concept of [...new Set(concepts)]) {
        const on = await claimsOn(concept, opts);
        for (const c of on) await keepOn(c.id);
        pages.push({ concept, checks: on.length });
      }
      if (!rule) return { ok: true, case: caseIdOf(made), pages };
      // What the person said it should have done: a check of its own, this job its first case.
      const added = await cap.addCheck({ concept: rule.concept, text: rule.text }, caller);
      if (!("ok" in added)) return { error: added.error };
      await keepOn(added.id);
      const page = pages.find((p) => p.concept === rule.concept);
      if (page && !added.existing) page.checks++;
      else if (!page) pages.push({ concept: rule.concept, checks: 1 });
      return { ok: true, case: caseIdOf(made), pages, rule: added.id };
    },

    async setCases({ claim, cases, fromJobs, budgetJob, openOnly }) {
      if (openOnly && (await reader.getClaim(claim, { includeSealed: true }))?.sealed) return { error: `claim "${claim}" is sealed: its cases are an admin's to set` };
      const testable = await caseSubjectsOf(claim);
      if ("error" in testable) return testable;
      const jobCases: Case[] = [];
      for (const job of fromJobs ?? []) {
        const getRunEvents = deps.store.getRunEvents?.bind(deps.store);
        if (!getRunEvents) return { error: "this server cannot read a past job's turns" };
        const made = await caseFromJob({ dataDir: deps.dataDir, getRunEvents }, job);
        if ("error" in made) return { error: made.error };
        jobCases.push(made);
      }
      const base = cases ?? (await casesOf(claim)).map(({ id: _id, ...c }) => c);
      const parsed = caseSchema.array().safeParse([...base, ...jobCases]);
      if (!parsed.success) return { error: "cases is a list of { workflow, input, params?, cut? }" };
      const kept = parsed.data.filter((c, i, all) => all.findIndex((x) => caseIdOf(x) === caseIdOf(c)) === i);
      // Adding (no `cases`): the claim keeps its newest, the oldest past the cap let go.
      if (cases === undefined) {
        const max = keptMax(base.length, await budgeted(budgetJob));
        if (kept.length > max) kept.splice(0, kept.length - max);
      }
      const problem = await validCases(kept, budgetJob);
      if (problem) return { error: problem };
      // Taken away: this claim's edge alone. The case, its other claims and every verdict on it stay.
      const wanted = new Set(kept.map(caseIdOf));
      for (const t of await linkedTo(claim)) if (!wanted.has(t.id)) await graph.edges.delete({ ref_id: t.edge_ref_id, edge: CLAIM_EDGES.TESTS });
      await notePages(jobCases);
      await link(claim, kept);
      return { ok: true, cases: await casesOf(claim) };
    },

    async generateCases(opts = {}) {
      if (!deps.store.getRunEvents) return { error: "this server cannot read a past job's turns" };
      const result = await generateRefutedTestCases(
        {
          graph: { nodes: graph.nodes, edges: graph.edges },
          reader,
          dataDir: deps.dataDir,
          store: {
            getRunEvents: deps.store.getRunEvents.bind(deps.store),
            ...(deps.store.getRunStart ? { getRunStart: deps.store.getRunStart.bind(deps.store) } : {}),
          },
          hasWorkflow: deps.hasWorkflow,
          ...(deps.validateParams ? { validateParams: deps.validateParams } : {}),
        },
        opts,
      );
      return { ok: true, result };
    },

    async trial({ claim, package: pkg, n, root, by, budgetJob, budgetUsd, branch, branches, record }) {
      if (!claim === !pkg) return { error: "a trial runs a claim's cases (`claim`) or a task set's (`package`): name one" };
      if (budgetUsd !== undefined) {
        if (budgetJob) return { error: "this run's job has a budget already: its trial spends that" };
        if (!deps.setBudget) return { error: "a trial takes no budget of its own here" };
        if (!(Number.isFinite(budgetUsd) && budgetUsd > 0)) return { error: "budgetUsd is a positive number of dollars" };
      }
      const withBudget = budgetUsd !== undefined || (await budgeted(budgetJob));
      const each = Number.isInteger(n) && n >= 1 && (n <= TRIAL_N_MAX || (n <= BUDGETED_MAX && withBudget)) ? n : null;
      if (!each) return { error: `n is a whole number from 1 to ${TRIAL_N_MAX} (to ${BUDGETED_MAX} on a job with budget left): the samples of each case` };
      // Its arms: on a branch, every sample of that arm runs on it, its pages and its params (src/branches.ts).
      const arms = branches?.length ? branches : [branch ?? "main"];
      if (branch && branches?.length) return { error: "give `branch` or `branches`, not both" };
      if (arms.length > ARMS_MAX) return { error: `a trial compares at most ${ARMS_MAX} arms` };
      if (new Set(arms).size !== arms.length) return { error: "an arm is named twice" };
      for (const b of arms) if (b !== "main" && !(await deps.branches?.get(b))) return { error: `no branch "${b}" — GET /branches lists them` };
      const branchOfArm = (a: number) => (arms[a] === "main" ? undefined : arms[a]);
      let concept: string | undefined;
      let cases: TestCase[];
      let subjects: SubjectRef[];
      if (claim) {
        const testable = await caseSubjectsOf(claim);
        if ("error" in testable) return testable;
        subjects = testable.subjects;
        concept = subjects.find((s): s is { kind: "concept"; name: string } => s.kind === "concept")?.name;
        // A trial's root is observed on every sample, so its claims judge the runs:
        // only the claim's own Concept or one above it, never an unrelated tree.
        if (root && !concept) return { error: `root observes a tree of Concepts, and claim "${claim}" is not on a Concept` };
        if (root && concept && root !== concept && !(await ancestorsOf(concept)).has(root)) {
          return { error: `root "${root}" is not "${concept}" or a Concept above it: a trial observes the tree its claim's Concept is in` };
        }
        cases = (await casesOf(claim)).slice(-(withBudget ? BUDGETED_MAX : CASES_MAX));
        if (!cases.length) return { error: "this check has no case yet: add a message that tests it" };
      } else {
        // A task set: every case of the claims its claim sets hold (about workflows it does not ship).
        if (root) return { error: "root observes a tree of Concepts: a task set's claims are on workflows" };
        const said = (await reader.workflowClaimsBySpeaker({ speaker: pkg!, includeSealed: true })).filter((r) => !r.workflow.startsWith(`${pkg}/`));
        if (!said.length) return { error: `no task set "${pkg}" here: a package installed here whose claim sets hold claims (knowledge/trials lists them)` };
        subjects = [...new Set(said.map((r) => r.workflow))].map((name) => ({ kind: "workflow" as const, name }));
        const byId = new Map<string, TestCase>();
        for (const r of said) for (const c of await casesOf(r.claim.id)) byId.set(c.id, c);
        cases = [...byId.values()];
        if (!cases.length) return { error: `the task set "${pkg}" has no case` };
        if (cases.length > SET_CASES_MAX) return { error: `a trial runs at most ${SET_CASES_MAX} cases of a task set, and "${pkg}" has ${cases.length}` };
      }
      if (cases.some((c) => c.start)) {
        for (const b of arms) if ((await deps.branches?.get(b))?.versions) return { error: `nothing was run: ${freshOnVersions(b)}` };
      }
      const batch: Batch = { id: newId(), ...(concept ? { concept } : {}), ...(claim ? { claim } : { package: pkg! }), ...(arms.length === 1 && branchOfArm(0) ? { branch: branchOfArm(0)! } : {}), ...(record ? { record: true as const } : {}), total: 0, done: 0, errors: [] };
      // A budget of its own: a job made for the trial, holding the person's amount.
      if (budgetUsd !== undefined) {
        budgetJob = `experiment-${batch.id}`;
        await deps.setBudget!(budgetJob, budgetUsd);
      }
      if (!concept) touches.set(batch.id, subjects);
      const rec: TrialRecord = {
        id: batch.id,
        at: (deps.now?.() ?? new Date()).toISOString(),
        ...(by ? { by } : {}),
        ...(budgetJob ? { budgetJob } : {}),
        ...(claim ? { claim } : { package: pkg! }),
        ...(root ? { root } : {}),
        n: each,
        arms,
        cases: Object.fromEntries(cases.map((c) => [c.id, { request: labelOf(c), workflow: c.workflow }])),
        samples: [],
        status: "running",
        ...(record ? { record: true as const } : {}),
      };
      // A case's samples on every arm side by side, so a budget that runs out leaves the arms alike.
      const samples: Sampled[] = [];
      for (const c of cases) {
        const judges = await claimsOfCase(c.id, claim);
        for (let i = 0; i < each; i++) {
          for (let a = 0; a < arms.length; a++) {
            const slot = rec.samples.push({ arm: a, case: c.id, state: "queued" }) - 1;
            samples.push({ c, claims: judges, slot, ...(root ? { root } : {}), ...(branchOfArm(a) ? { branch: branchOfArm(a)! } : {}) });
          }
        }
      }
      kept.set(rec.id, rec);
      await saveRecord(rec);
      await start(batch, { by, ...(budgetJob ? { budgetJob } : {}) }, samples);
      return { ok: true, batch };
    },

    async stop({ id, job, why }) {
      const rec = id ? await readRecord(id) : null;
      if (id && !rec && !batches.has(id)) return { error: `no trial "${id}" here` };
      if (id && job !== undefined && (rec ? rec.budgetJob : budgets.get(id)) !== job) return { error: `the trial "${id}" is not this job's: a job stops only what it started` };
      if (rec && rec.status !== "running") return { error: `the trial "${id}" has ended` };
      const ids = id ? [id] : job ? [...batches.keys()].filter((b) => budgets.get(b) === job) : [];
      for (const one of ids) {
        const of = kept.get(one) ?? rec;
        const halt = stops.get(one);
        // The record first, so a restart from here on finds it stopped.
        if (of && !of.stopped) {
          of.stopped = why;
          for (const x of of.samples) if (x.state === "queued") Object.assign(x, { state: "unrun", why });
          // None of it is running here (a restart or a drain left it): it ends now.
          await (kept.has(one) ? saveRecord(of) : endTrial(of));
        }
        if (!halt || halt.signal.aborted) continue;
        batches.get(one)?.errors.unshift(why);
        halt.abort(why);
      }
      return { ok: true, stopped: ids };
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
      // A chat's page changes: both sides read off its cards.
      let chat: { changes: ConceptChange[]; base: Map<string, SideSnapshot> } | undefined;
      if (input.conversation && !input.test) {
        const built = await chatChanges(input.conversation);
        if ("error" in built) return built;
        chat = built;
      }
      const wantsMulti = Boolean(existingMulti || input.changes?.length || input.root || input.from || chat);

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
        // The cases its checks are tested by that read the page, once each, with every claim each tests.
        const picked = input.cases ?? rec.cases;
        const chosen = await casesForTest(list, new Set([concept]), picked, input.budgetJob);
        if ("error" in chosen) return chosen;
        const { cases, skipped } = chosen;
        if (!cases.size) return { error: "no check on this Concept has a case yet: add a message to one first" };
        await keepPicked(rec, input.cases);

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
        const changeSide: 0 | 1 = o.page === 0 ? 1 : 0;
        for (const c of cases.values()) {
          const judges = await claimsOfCase(c.id);
          const missing = both ? each : Math.max(0, each - (have.get(c.id)?.size ?? 0));
          for (let i = 0; i < missing; i++) samples.push({ c, claims: judges, side: o.page });
          for (let i = 0; i < each; i++) samples.push({ c, claims: judges, branch, side: changeSide });
        }
        const batch: Batch = { id: newId(), concept, test: rec.id, total: 0, done: 0, errors: [] };
        await start(batch, { by: input.by, budgetJob: input.budgetJob }, samples, () => dropBranch(branch));
        return { ok: true, test: rec.id, batch, ...(await casesAnswer(cases, skipped, input.openOnly)) };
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
        const chosen = await casesForTest(allClaims, touchedOf(rec.sides[0].changes ?? {}, rec.sides[1].changes ?? {}), input.cases ?? rec.cases, input.budgetJob);
        if ("error" in chosen) return chosen;
        const { cases, skipped } = chosen;
        if (!cases.size) return { error: "no check on this Concept tree has a case yet: add a message to one first" };
        await keepPicked(rec, input.cases);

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
        const changeAt: 0 | 1 = o.page === 0 ? 1 : 0;
        for (const c of cases.values()) {
          const judges = await claimsOfCase(c.id);
          for (let i = 0; i < each; i++) samples.push({ c, claims: judges, ...(baseBranch ? { branch: baseBranch } : {}), root, side: o.page });
          for (let i = 0; i < each; i++) samples.push({ c, claims: judges, branch: changedBranch, root, side: changeAt });
        }
        const batch: Batch = { id: newId(), concept: root, test: rec.id, total: 0, done: 0, errors: [] };
        await start(batch, { by: input.by, budgetJob: input.budgetJob }, samples, () => cleanup(createdBranches));
        return { ok: true, test: rec.id, batch, ...(await casesAnswer(cases, skipped, input.openOnly)) };
      }

      // New multi-Concept test (`changes` or single-Concept `{ concept, docs }` with `from`/`root`).
      const rawChanges: ConceptChange[] = chat
        ? chat.changes
        : input.changes?.length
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
      const baseOverrides = new Map<string, SideSnapshot>(chat?.base);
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
      const chosen = await casesForTest(allClaims, touchedOf(Object.fromEntries(baseSnapshots), Object.fromEntries(changedOverrides)), input.cases, input.budgetJob);
      if ("error" in chosen) return chosen;
      const { cases, skipped } = chosen;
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
          ...(input.conversation && chat ? { conversation: input.conversation } : {}),
          ...(input.cases?.length ? { cases: [...input.cases] } : {}),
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

      if (existingSame) await keepPicked(rec, input.cases);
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
      // The side each of the two is on in the record: a test found again may
      // have been made the other way round.
      const baseAt: 0 | 1 = rec.sides[1].treeVersion === baseTreeVersion ? 1 : 0;
      const changedAt: 0 | 1 = baseAt === 0 ? 1 : 0;
      // The base side's runs it already has count on it as its own.
      const reused = [...cases.keys()].flatMap((id) => [...(have.get(id) ?? [])].slice(0, each));
      for (const run of reused) await recordSideRun(rec.id, baseAt, run);
      const samples: Sampled[] = [];
      for (const c of cases.values()) {
        const judges = await claimsOfCase(c.id);
        const missing = Math.max(0, each - (have.get(c.id)?.size ?? 0));
        for (let i = 0; i < missing; i++) samples.push({ c, claims: judges, ...(baseBranch ? { branch: baseBranch } : {}), root, side: baseAt });
        for (let i = 0; i < each; i++) samples.push({ c, claims: judges, branch: changedBranch, root, side: changedAt });
      }
      const batch: Batch = { id: newId(), concept: root, test: rec.id, total: 0, done: 0, errors: [] };
      await start(batch, { by: input.by, budgetJob: input.budgetJob }, samples, () => cleanup(createdBranches));
      return { ok: true, test: rec.id, batch, ...(await casesAnswer(cases, skipped, input.openOnly)) };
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
      const ordinary = new Map<string, SideSnapshot>();

      for (const name of names) {
        const snap = targetChanges[name]!;
        const cur = await conceptIn(graph.namespace, name);
        if (snap === null && !cur) continue;
        if (snap !== null && cur && cur.docs === snap.docs && (snap.description === undefined || cur.description === snap.description)) continue;
        effective.set(name, snap);
        const source = gitMap.get(name);
        if (source) {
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
          gitPages.map(({ source, snap, currentPage }) => {
            if (snap === null) return { source };
            // An empty description is the page with none: its attribute dropped.
            const { description: _had, ...otherAttributes } = currentPage!.page.attributes ?? {};
            const nextPage = {
              ...currentPage!.page,
              docs: snap.docs,
              ...(snap.description ? { description: snap.description, attributes: { ...currentPage!.page.attributes, description: snap.description } } : {}),
              ...(snap.description === "" ? { description: "", attributes: otherAttributes } : {}),
            };
            return { source, text: renderConceptPage(nextPage) };
          }),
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
      };
    },

    async sample({ workflow, run }, opts = {}) {
      const s = await deps.store.getRunSummary(workflow, run).catch(() => null);
      if (!s?.trial) return null;
      if (hiddenRun(s) && !opts.includeSealed) throw new Error(`run ${run} of ${workflow} is a hidden task's: only its trial's counts are read here`);
      const files = await artifactsCap.list(run).catch(() => [] as string[]);
      return {
        status: s.status,
        input: s.input,
        ...(s.output !== undefined ? { output: s.output } : {}),
        ...(s.error?.message ? { error: s.error.message } : {}),
        ...(files.length ? { files } : {}),
      };
    },

    async samples(workflow, o = {}) {
      const limit = Math.max(1, Math.min(200, Math.trunc(o.limit ?? 50)));
      const rows = await reader.evidenceForRuns(workflow, { ...(o.before ? { before: o.before } : {}), limit, ...(o.includeSealed ? { includeSealed: true } : {}) });
      // The page is `limit` runs with any verdict, newest first: the last
      // row's run is where the next page starts.
      const paged = new Set(rows.map((e) => e.source?.run_id).filter(Boolean));
      const next = paged.size === limit ? rows.at(-1)?.source?.run_id : undefined;
      const byRun = new Map<string, Omit<SampleRow, "run" | "workflow" | "runs"> & { caseId?: string }>();
      for (const e of rows) {
        const s = sampleOf(e);
        if (!s) continue;
        const r = byRun.get(s.run) ?? { verdicts: [] };
        r.verdicts.push({ claim: e.claim_id, text: e.claim_text, check: e.check_id!, supports: s.supports, ...(s.content ? { content: s.content } : {}) });
        if (s.at !== undefined && (r.at === undefined || s.at > r.at)) r.at = s.at;
        r.caseId ??= s.case;
        r.branch ??= s.branch;
        if (s.trial) r.trial = true;
        byRun.set(s.run, r);
      }
      const kept = [...byRun].filter(([, r]) => !o.branch || (o.branch === "main" ? !r.branch : r.branch === o.branch));
      const cases = await reader.testCasesByIds(kept.map(([, r]) => r.caseId).filter((id): id is string => !!id));
      const samples: SampleRow[] = [];
      for (const [run, { caseId, ...r }] of kept) {
        const summary = await deps.store.getRunSummary(workflow, run).catch(() => null);
        const runs = await membersOf(deps.dataDir, { workflow, runId: run });
        const known = caseId ? cases.get(caseId) : undefined;
        const said = (await answeredTurns(workflow, run)).map((t) => t.said);
        const spent = said.length ? await spendOf(workflow, run) : undefined;
        const row: SampleRow = {
          run,
          workflow,
          ...(summary?.status ? { status: summary.status } : {}),
          ...((r.branch ?? summary?.branch) ? { branch: r.branch ?? summary!.branch! } : {}),
          ...(caseId ? { case: known ? caseOfRow(known) : { id: caseId } } : {}),
          ...(r.trial ? { trial: true as const } : {}),
          ...(r.at !== undefined ? { at: r.at } : {}),
          ...(spent ? spent : { ...(typeof summary?.durationMs === "number" ? { ms: summary.durationMs } : {}), ...(summary ? { cost: summary.totals?.cost ?? 0 } : {}) }),
          verdicts: r.verdicts,
          runs,
          ...(said.length ? { said } : {}),
        };
        if (o.transcripts && deps.store.getRunEvents) {
          row.transcripts = [];
          for (const m of runs) {
            for (const e of await deps.store.getRunEvents(m.workflow, m.runId).catch(() => [])) {
              const messages = (e as { messages?: unknown }).messages;
              if (e.type === "step.end" && Array.isArray(messages)) row.transcripts.push({ ...m, step: e.path, messages });
            }
          }
        }
        samples.push(row);
      }
      return { samples, ...(next ? { next } : {}) };
    },

    async seed(pages, speaker) {
      const problems: string[] = [];
      const said = (line: string) => {
        problems.push(line);
        console.warn(`[trials] ${line}`);
      };
      for (const page of pages) {
        try {
          // The claims alone: their verdicts are many reads each, and nothing here asks for them.
          const have = await reader.claimsFor({ kind: "concept", name: page.name });
          // Seeds match git: the seeder's own claim on a sentence its file no longer carries is retired.
          const texts = new Set(page.claims.map((c) => c.text));
          for (const old of have) {
            if (old.speaker_name !== speaker || texts.has(old.claim_text.trim())) continue;
            const gone = await claims.retireClaim(old.id, { publisher: speaker, scoped: false, concepts: true });
            if (!("ok" in gone)) said(`${page.name}: a claim its file no longer carries was not retired: ${gone.error}`);
          }
          for (const c of page.claims) {
            if (!c.text || c.text.includes("{{")) continue;
            let id = have.find((x) => x.claim_text.trim() === c.text)?.id;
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

    async claimSets(sets, speaker) {
      const problems: string[] = [];
      const said = (line: string) => {
        problems.push(line);
        console.warn(`[trials] ${line}`);
      };
      try {
        const elsewhere = (w: string) => !w.startsWith(`${speaker}/`);
        const sealedOf = (set: ClaimSet) => set.sealed === true;
        // Every workflow it spoke of before is in the call, so what no set says now is retired.
        const byWorkflow = new Map<string, Array<{ text: string; checks: CheckSpecInput[]; sealed?: boolean }>>();
        for (const r of await reader.workflowClaimsBySpeaker({ speaker, includeSealed: true })) if (elsewhere(r.workflow)) byWorkflow.set(r.workflow, []);
        for (const set of sets) {
          const list = byWorkflow.get(set.workflow) ?? [];
          for (const c of set.claims) {
            if (list.some((x) => x.text === c.text.trim() && !!x.sealed === sealedOf(set))) continue;
            // Its checks judge its cases alone: a trial forces them, nothing else fires them.
            list.push({ text: c.text.trim(), checks: c.checks.map((k) => ({ ...k, policy: "manual" as const })), ...(sealedOf(set) ? { sealed: true } : {}) });
          }
          byWorkflow.set(set.workflow, list);
        }
        const entries = [...byWorkflow].map(([name, list]) => ({ subject: { kind: "workflow" as const, name }, claims: list }));
        const outcomes = entries.length ? await claims.applyPackageClaims(entries, speaker, { sets: true }) : [];
        for (const [i, o] of outcomes.entries()) if (o.error) said(`${speaker}'s claims about the workflow ${entries[i]!.subject.name} were not all recorded: ${o.error}`);
        // Each claim's cases are those of every set that holds it, replaced whole.
        const now = await reader.workflowClaimsBySpeaker({ speaker, includeSealed: true });
        const casesOf = new Map<string, Case[]>();
        for (const set of sets) {
          for (const c of set.claims) {
            const row = now.find((r) => r.workflow === set.workflow && r.claim.claim_text === c.text.trim() && !!r.claim.sealed === sealedOf(set));
            if (!row) continue;
            const list = casesOf.get(row.claim.id) ?? [];
            for (const k of set.cases) if (!list.some((x) => caseIdOf(x) === caseIdOf({ workflow: set.workflow, ...k }))) list.push({ workflow: set.workflow, ...k });
            casesOf.set(row.claim.id, list);
          }
        }
        for (const [claim, list] of casesOf) {
          const set = await cap.setCases({ claim, cases: list });
          if ("error" in set) said(`${speaker}: the cases of a claim of its claim sets were not recorded: ${set.error}`);
        }
      } catch (err) {
        said(`${speaker}: its claim sets were not recorded: ${errorText(err)}`);
      }
      return problems;
    },

    isEvalJob(job) {
      return evalJobs.has(job);
    },

    markEval(job) {
      return markEval(job);
    },

    async record(id, opts = {}) {
      // As it stands now: its samples go on ending while their claims' words are read.
      const rec = structuredClone(await readRecord(id));
      if (!rec) return null;
      const texts = new Map<string, { text?: string; sealed?: boolean }>();
      for (const claim of new Set(rec.samples.flatMap((x) => [...Object.keys(x.verdicts ?? {}), ...(x.missed ?? []).map((m) => m.claim)]))) {
        const row = await reader.getClaim(claim, { includeSealed: true }).catch(() => null);
        if (row) texts.set(claim, { ...(!row.sealed || opts.includeSealed ? { text: row.claim_text } : {}), ...(row.sealed ? { sealed: true } : {}) });
      }
      const b = rec.budgetJob ? await deps.budget?.(rec.budgetJob).catch(() => undefined) : undefined;
      return trialView(rec, {
        texts,
        hidden: await hiddenOf(Object.keys(rec.cases)),
        ...(opts.includeSealed ? { open: true } : {}),
        said: await saidOf(rec, opts.includeSealed),
        ...(b && rec.budgetJob ? { budget: { ...b, job: rec.budgetJob } } : {}),
      });
    },

    async dataset(id, opts = {}) {
      const rec = await readRecord(id);
      const path = datasetPath(id);
      if (!rec || !path) return { error: `no trial "${id}" here` };
      if (!rec.record) return { error: "this trial kept no model calls: run it again with `record`" };
      const holdOut = opts.holdOut ?? 0;
      if (!Number.isInteger(holdOut) || holdOut < 0) return { error: "holdOut is a whole number of samples, 0 or more" };
      const arms = opts.arms?.length ? opts.arms : rec.arms;
      const unknownArm = arms.find((a) => !rec.arms.includes(a));
      if (unknownArm) return { error: `the trial has no arm "${unknownArm}": its arms are ${rec.arms.join(", ")}` };
      const unknownCase = opts.cases?.find((c) => !(c in rec.cases));
      if (unknownCase) return { error: `the trial has no case "${unknownCase}" (knowledge/trials lists its cases)` };
      const armsIn = new Set(arms.map((a) => rec.arms.indexOf(a)));
      const casesIn = opts.cases?.length ? new Set(opts.cases) : undefined;
      const left = { failed: 0, unjudged: 0, unended: 0, unrecorded: 0 };
      const samples: DatasetSample[] = [];
      for (const x of rec.samples) {
        if (!armsIn.has(x.arm) || (casesIn && !casesIn.has(x.case))) continue;
        if (x.state !== "done" || !x.run) {
          left.unended++;
          continue;
        }
        const verdicts = Object.values(x.verdicts ?? {});
        if (!verdicts.length) {
          left.unjudged++;
          continue;
        }
        if (!verdicts.every(Boolean)) {
          left.failed++;
          continue;
        }
        const workflow = rec.cases[x.case]?.workflow ?? "";
        const loops: DatasetSample["loops"] = [];
        for (const m of await membersOf(deps.dataDir, { workflow, runId: x.run }).catch(() => [{ workflow, runId: x.run! }])) {
          for (const c of (await deps.store.modelCalls?.(m.workflow, m.runId).catch(() => [])) ?? []) if (isLoop(c.record)) loops.push(c.record);
        }
        if (!loops.length) {
          left.unrecorded++;
          continue;
        }
        // A person who answered: the turn their last message began starts what is trained.
        const last = (await answeredTurns(workflow, x.run)).at(-1);
        const ts = last ? (await deps.store.getRunStart?.(last.workflow, last.runId).catch(() => null))?.ts : undefined;
        const answeredAt = ts ? Date.parse(ts) : undefined;
        samples.push({ run: x.run, case: x.case, arm: rec.arms[x.arm]!, ...(answeredAt !== undefined && Number.isFinite(answeredAt) ? { answeredAt } : {}), loops });
      }
      const held = heldOutOf(samples.map((x) => x.run), holdOut);
      const scrub = scrubber((await deps.secretValues?.().catch(() => [] as string[])) ?? []);
      await mkdir(datasetsDir, { recursive: true });
      let conversations = 0;
      let trained = 0;
      let bytes = 0;
      const file = await open(`${path}.tmp`, "w");
      try {
        for (const x of samples) {
          for (const line of conversationsOf(x, held.has(x.run) ? "test" : "train", scrub)) {
            const text = JSON.stringify(line) + "\n";
            await file.write(text);
            conversations++;
            trained += line.messages.filter((m) => m.trainable).length;
            bytes += Buffer.byteLength(text);
          }
        }
      } finally {
        await file.close();
      }
      await rename(`${path}.tmp`, path);
      const info: DatasetInfo = {
        at: (deps.now?.() ?? new Date()).toISOString(),
        ...(opts.by ? { by: opts.by } : {}),
        arms,
        ...(opts.cases?.length ? { cases: opts.cases } : {}),
        holdOut,
        samples: samples.length,
        heldOut: held.size,
        conversations,
        trained,
        bytes,
        left,
      };
      rec.dataset = info;
      await saveRecord(rec);
      return { ok: true, dataset: info };
    },

    async datasetFile(id) {
      const path = datasetPath(id);
      return path && existsSync(path) ? path : null;
    },

    async records(opts = {}) {
      const names = (await readdir(runsDir).catch(() => [] as string[])).filter((f) => f.endsWith(".json"));
      const all: TrialRecord[] = [];
      for (const f of names) {
        const rec = await readRecord(f.slice(0, -5));
        if (rec?.id && Array.isArray(rec.samples)) all.push(rec);
      }
      all.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
      const out: TrialSummary[] = [];
      for (const rec of all.slice(0, Math.max(1, Math.min(200, opts.limit ?? 50)))) {
        const b = rec.budgetJob ? await deps.budget?.(rec.budgetJob).catch(() => undefined) : undefined;
        out.push({
          id: rec.id,
          at: rec.at,
          ...(rec.ended ? { ended: rec.ended } : {}),
          ...(rec.by ? { by: rec.by } : {}),
          status: rec.status,
          ...(rec.claim ? { claim: rec.claim } : {}),
          ...(rec.package ? { package: rec.package } : {}),
          n: rec.n,
          arms: rec.arms,
          cases: Object.keys(rec.cases).length,
          samples: rec.samples.length,
          done: rec.samples.filter((x) => x.state === "done").length,
          lost: rec.samples.filter((x) => x.state === "lost").length,
          left: rec.samples.filter((x) => x.state === "queued" || x.state === "running").length,
          cost: Math.round(rec.samples.reduce((n, x) => n + (x.cost ?? 0), 0) * 1e4) / 1e4,
          ...(b && rec.budgetJob ? { budget: { ...b, job: rec.budgetJob } } : {}),
        });
      }
      return out;
    },

    async taskSets() {
      const by = new Map<string, { claims: string[]; workflows: Set<string> }>();
      for (const r of await reader.workflowClaimsBySpeaker({ includeSealed: true })) {
        if (!/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(r.speaker) || r.workflow.startsWith(`${r.speaker}/`)) continue;
        const set = by.get(r.speaker) ?? { claims: [], workflows: new Set<string>() };
        set.claims.push(r.claim.id);
        set.workflows.add(r.workflow);
        by.set(r.speaker, set);
      }
      const out: Array<{ package: string; claims: number; cases: number; workflows: string[] }> = [];
      for (const [pkg, set] of [...by].sort(([a], [b]) => a.localeCompare(b))) {
        const cases = new Set<string>();
        for (const claim of set.claims) for (const c of await linkedTo(claim)) cases.add(c.id);
        out.push({ package: pkg, claims: set.claims.length, cases: cases.size, workflows: [...set.workflows].sort() });
      }
      return out;
    },

    async sweep() {
      if (deps.branches) for (const b of await deps.branches.list().catch(() => [])) if (b.name.startsWith(TEST_BRANCH)) await dropBranch(b.name);
      // A kept trial a restart cut short: what had not ended runs again.
      for (const f of (await readdir(runsDir).catch(() => [] as string[])).filter((x) => x.endsWith(".json"))) {
        const rec = await readJson<TrialRecord>(join(runsDir, f));
        if (!rec || rec.status !== "running" || kept.has(rec.id) || !Array.isArray(rec.samples)) continue;
        try {
          await resume(rec);
        } catch (err) {
          kept.delete(rec.id);
          console.warn(`[trials] the trial ${rec.id} was not resumed: ${errorText(err)}`);
        }
      }
    },
  };
  return cap;
}
