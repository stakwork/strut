/**
 * The KNOWLEDGE door: what a workflow that tends the Concept tree works
 * through (the `dream` first, `src/workflows/system/dream/`). Keeping the
 * claims about Concepts is AI-driven, and it is never part of ordinary work:
 * the builder's tools, the meta surface and the job, builder and
 * orchestrator seeds hold none of this (`ClaimActor.concepts`,
 * claims-authoring.ts). The `knowledge/*` steps are thin over it, and the
 * ones that write are sealed, so the meta surface can neither run them nor
 * publish a workflow that reaches them.
 *
 *   - `page`: one Concept as a TENDER reads it — its docs, the pages under
 *     it, the claims on it with what the evidence says. Not an observation:
 *     no version is recorded, so tending a page is never checked against
 *     the claims about it (`graph/graph-get` is how work OPENS a page);
 *   - `claims`: every Concept carrying claims, with them — what a keeper
 *     scans for the rules that do not hold, without opening every page;
 *   - `opened`: which pages a run opened, read off its log — what tells
 *     "the page was never opened" from "it was opened and not followed";
 *   - `used` and `tree`: how many of the assistant's and its jobs' turns
 *     used each Concept, off the runs' logs, and every Concept of a tree:
 *     what a keeper promotes by;
 *   - `addClaim`: one sentence a Concept's readers must hold to, written
 *     directly, with the STANDARD check: the `concept-check` workflow, a
 *     model judging each piece of work that opened the page (src/work.ts)
 *     against the sentence, its one tool a read of that work's files. A
 *     tender never writes a check's config: what it reads (conversations)
 *     is untrusted text, and a check is something strut runs;
 *   - `addEvidence`: what a person SAID about a run's work, as their word
 *     against (or for) a claim — only about a run that opened the page;
 *   - `cycles`: what the dream did, afterwards — its recent runs that read
 *     something, each with its lessons (what a person said or what
 *     happened, the claim, the change). Read off the run store, so it
 *     quotes the conversations the dream read: its step
 *     (`knowledge/cycles`) answers strut's own page shown to an admin and
 *     no one else;
 *   - `compare`: main against a Concept BRANCH over the same claims
 *     (plans/concept-evals.md item d) — each side's status, and what the
 *     works run on each said — so a candidate tree is measured.
 *
 * In a run that replays a past job (`asOf`) a page, its links and its claims
 * are those made before the cut. A claim's status is worked out from every
 * finding, those since the cut too, so there each reads `unknown`, and the
 * list of every claim with its status is off. It adds no claim and records
 * no word there.
 *
 * On a branch (`onBranch`) the door reads the branch's pages and each
 * claim's status there; a claim it adds is main's, shared (ruling 4), and a
 * person's word it records is about the run it cites, on that run's branch.
 *
 * Changing a Concept is not here: a tender changes it with the ordinary
 * graph steps, and where its tree is reviewed they are under its workflow's
 * `approve:`, so a person decides each change first.
 */
import { toSubjectRef, type ClaimActor, type ClaimListing, type ClaimsAuthoring } from "./claims-authoring.js";
import type { GraphBackend } from "./graph/backend.js";
import { cutSql, readsOnly, type GraphCut } from "./graph/cut.js";
import { pastTestRefusal } from "./job-case.js";
import {
  compareClaimStats,
  fisherExactTwoSided,
  type CaseRunVerdict,
  type ClaimCount,
  type ClaimSide,
  type CompareOutcome,
  type ConceptVersionScope,
  type EvidenceRow,
} from "./graph/claims.js";
import type { RunEvent, RunStatus, RunSummary } from "./core.js";
import { JOB_WORKFLOW } from "./job-seed.js";
import { ORCHESTRATOR_WORKFLOW } from "./orchestrator-seed.js";
import type { RunStore } from "./store.js";
import { typeValue } from "./graph/strut-schemas.js";
import { conceptsOpenedIn, type Verifier } from "./verify.js";

/** The workflow every claim written here is checked by. */
export const CONCEPT_CHECK_WORKFLOW = "concept-check";

/** The most of a page's docs a tender is shown (`context/concept`'s cap). */
export const KNOWLEDGE_DOCS_MAX = 6000;

/** The most claims one run may add: each is a paid check on every later
 *  version of its page. A runaway tender stops here. */
export const KNOWLEDGE_CLAIMS_PER_RUN = 10;

/** The workflow that tends the tree (src/workflows/system/dream/): its runs
 *  are the cycles `cycles` lists. */
export const DREAM_WORKFLOW = "dream";

/** The most of the dream's runs one `cycles` read looks through, newest
 *  first: a quiet dream (nothing new to read) is skipped, not counted. */
export const DREAM_CYCLES_SCAN = 200;

/** The works `compare` lists on each side of a claim, newest first, unless asked for more (at most 50). */
export const COMPARE_WORKS = 10;

const CONCEPT = "Concept";
const PARENT_OF = "PARENT_OF";
const ABOUT = "ABOUT";

/** The door's author: an AI, at a door that keeps the Concept tree. */
const TENDER: ClaimActor = { publisher: "ai", scoped: false, concepts: true };

export interface KnowledgeClaim {
  id: string;
  text: string;
  status: ClaimListing["status"];
  /** Current-version verdict count and one-sided 95% Clopper–Pearson lower bound. */
  count?: ClaimCount;
  /** Who wrote it (`ai`, `person`, a name). */
  speaker?: string;
  /** True when the Claim lives in `SEALED_CLAIMS_NAMESPACE`. */
  sealed?: true;
  /** The newest evidence carrying the verdict: what was observed or said. */
  latest?: { content?: string; mode?: string; by?: string };
}

export interface KnowledgePage {
  ref_id: string;
  name: string;
  description?: string;
  /** The page's text, cut at `KNOWLEDGE_DOCS_MAX`. */
  docs: string;
  docs_truncated?: true;
  /** The pages that list it, by name. None: a root. */
  parents: string[];
  /** The pages under it: what an agent that read this page is shown to
   *  choose from, before it opens one. */
  children: Array<{ name: string; description?: string; has_claims?: true; work?: KnowledgeWork }>;
  claims: KnowledgeClaim[];
  /** What it links to over time (`workOf`); absent when it links nothing. */
  work?: KnowledgeWork;
}

/**
 * What a Concept links to with `ABOUT` (the jobs, deliverables and apps it is
 * about), over time: how many records, of which types, and the days and
 * separate calendar weeks they fall in. Each record is dated by its own time
 * (a job's start, an artifact's creation), never by when it was linked: links
 * are made in bursts. What a tender reads to see how long a topic has been
 * worked on, without opening every link.
 */
export interface KnowledgeWork {
  records: number;
  /** Records by node type, e.g. { StrutJob: 32, StrutArtifact: 6 }. */
  kinds: Record<string, number>;
  /** The first and the last record's day (UTC, YYYY-MM-DD); absent when none is dated. */
  first?: string;
  last?: string;
  /** How many separate calendar weeks (Monday to Sunday, UTC) the dates fall in. */
  weeks: number;
}

/** The fields a record's own time is read from, first that holds: a job's or
 *  a run's start, a version's publish, else when the node was made. */
const WORK_TIMES = ["started_at", "published_at", "created_at"] as const;

const DAY_MS = 86_400_000;

/** A stored time as epoch ms: a number (seconds below 10^11, as strut's own
 *  times; ms above, as its stamps) or a date string; undefined when it is neither. */
function epochMs(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? (Number.isFinite(Number(v)) ? Number(v) : Date.parse(v)) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1e11 ? n * 1000 : n;
}

/** Pure: the work of a Concept from the records it links to, each with its
 *  type and the times `WORK_TIMES` names; undefined when there are none. */
export function workOf(records: ReadonlyArray<{ type?: string; at?: Record<string, unknown> }>): KnowledgeWork | undefined {
  if (!records.length) return undefined;
  const kinds: Record<string, number> = {};
  const days: number[] = [];
  for (const r of records) {
    const type = r.type ?? "Thing";
    kinds[type] = (kinds[type] ?? 0) + 1;
    const ms = WORK_TIMES.map((f) => epochMs(r.at?.[f])).find((t) => t !== undefined);
    if (ms !== undefined) days.push(Math.floor(ms / DAY_MS));
  }
  // 1970-01-01 was a Thursday: day + 3 counts weeks from a Monday.
  const weeks = new Set(days.map((d) => Math.floor((d + 3) / 7))).size;
  const iso = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
  return {
    records: records.length,
    kinds,
    ...(days.length ? { first: iso(Math.min(...days)), last: iso(Math.max(...days)) } : {}),
    weeks,
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A node type as a reader says it, counted: StrutJob → "job(s)", PullRequest → "pull request(s)". */
function kindWords(type: string, n: number): string {
  const words = type.replace(/^Strut(?=[A-Z])/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return `${n} ${words}${n === 1 ? "" : "s"}`;
}

/** Pure: `work` as one line, e.g. "Linked to 41 records (32 jobs, 6 artifacts,
 *  3 apps) in 11 separate weeks, 2 Oct – 24 Dec." */
export function renderWork(w: KnowledgeWork): string {
  const kinds = Object.entries(w.kinds)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([t, n]) => kindWords(t, n))
    .join(", ");
  const head = `Linked to ${w.records} record${w.records === 1 ? "" : "s"} (${kinds})`;
  if (!w.first || !w.last) return `${head}.`;
  const [fy, fm, fd] = w.first.split("-").map(Number) as [number, number, number];
  const [ly, lm, ld] = w.last.split("-").map(Number) as [number, number, number];
  const day = (y: number, m: number, d: number, year: boolean) => `${d} ${MONTHS[m - 1]}${year ? ` ${y}` : ""}`;
  const years = fy !== ly;
  const span = w.first === w.last ? day(ly, lm, ld, false) : `${day(fy, fm, fd, years)} – ${day(ly, lm, ld, years)}`;
  return `${head} in ${w.weeks === 1 ? "1 week" : `${w.weeks} separate weeks`}, ${span}.`;
}

/** A Concept that carries claims, with them (`claims`). */
export interface KnowledgeClaimed {
  concept: string;
  ref_id: string;
  claims: KnowledgeClaim[];
}

/** The most turns one `used` read looks through in each workflow, newest first. */
export const USED_TURNS_SCAN = 300;

/** The workflows whose turns are handed the server's memory (`context/memory`). */
const MEMORY_WORKFLOWS = [ORCHESTRATOR_WORKFLOW, JOB_WORKFLOW];

/** One lesson as the dream answers it: what a person said, or what happened
 *  when nobody said it, the claim it wrote on a page, and the change it made
 *  to the tree. */
export interface DreamLesson {
  /** Where a person said it. */
  session?: string;
  turn?: number;
  said?: string;
  /** What happened, when no person's words are behind it. */
  happened?: string;
  concept: string;
  /** Absent when nothing is asked of later work: an event, a goal, a page moved. */
  claim?: string;
  claim_id?: string;
  recorded?: boolean;
  /** The change, in a line (`proposed` before review became a switch). */
  change?: string;
}

/** One dream that read something: when, which tree, whether a person
 *  reviewed its changes, and what it learned. What it CHANGED is the
 *  history's (`history/read log { run }`). */
export interface DreamCycle {
  run: string;
  status: RunStatus;
  startedAt: string;
  finishedAt: string;
  /** The root of the tree it tended. */
  tree: string;
  source?: string;
  /** Its changes waited for a person (proposals), not made at once. */
  review: boolean;
  /** The turns it read; 0 when it failed before reading them. */
  turns: number;
  /** The records it read that changed in the graph; absent: none. */
  changes?: number;
  /** It stopped at its limit: the rest wait for the next dream. */
  more?: true;
  lessons: DreamLesson[];
  stuck: string[];
  error?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A run of the dream as a cycle, or null: parked, or quiet
 *  (it ended with nothing new to read). */
export function cycleOf(s: RunSummary): DreamCycle | null {
  if (s.status === "waiting") return null;
  const input = isRecord(s.input) ? s.input : {};
  const out = isRecord(s.output) ? s.output : {};
  const count = (k: string) => (typeof out[k] === "number" ? (out[k] as number) : 0);
  const turns = count("turns");
  const changes = count("changes");
  if (s.status === "success" && turns + changes === 0) return null;
  const tree = text(out["root"]) ?? text(input["root"]) ?? "";
  const source = text(input["source"]);
  const lessons = (Array.isArray(out["lessons"]) ? out["lessons"] : []).filter(isRecord).map((l): DreamLesson => {
    const change = text(l["change"]) ?? text(l["proposed"]);
    return {
      ...(text(l["session"]) ? { session: String(l["session"]) } : {}),
      ...(typeof l["turn"] === "number" ? { turn: l["turn"] } : {}),
      ...(text(l["said"]) ? { said: String(l["said"]) } : {}),
      ...(text(l["happened"]) ? { happened: String(l["happened"]) } : {}),
      concept: String(l["concept"] ?? ""),
      ...(text(l["claim"]) ? { claim: String(l["claim"]) } : {}),
      ...(text(l["claim_id"]) ? { claim_id: String(l["claim_id"]) } : {}),
      ...(typeof l["recorded"] === "boolean" ? { recorded: l["recorded"] } : {}),
      ...(change ? { change } : {}),
    };
  });
  return {
    run: s.runId,
    status: s.status,
    startedAt: s.startedAt,
    finishedAt: s.finishedAt,
    tree,
    ...(source ? { source } : {}),
    review: (out["review"] ?? input["review"]) === true,
    turns,
    ...(changes ? { changes } : {}),
    ...(out["more"] === true ? { more: true as const } : {}),
    lessons,
    stuck: (Array.isArray(out["stuck"]) ? out["stuck"] : []).filter((x): x is string => typeof x === "string"),
    ...(s.error?.message ? { error: s.error.message } : {}),
  };
}

/** One side of a claim in `compare`: main, or the branch. */
export interface CompareSide {
  /** The Concept's version (or subtree version for `scope: "tree"`) on this side; absent: none here. */
  version?: string;
  status: ClaimListing["status"];
  /** The verdicts on this side's CURRENT Concept (or subtree), one per check per work. */
  supports: number;
  refutes: number;
  /** Count of current-version verdicts with one-sided 95% Clopper–Pearson lower bound. */
  count: ClaimCount;
  /** The works judged on this side, any version, newest first: the run (a
   *  work's root), its verdict, what was observed or said. */
  works: Array<{ workflow?: string; run?: string; version?: string; current: boolean; supports: boolean; content?: string; by?: string; at?: number }>;
}

/** A claim on main and on a branch, side by side. */
export interface CompareClaim {
  /** The Concept the claim is on, for a compare of pages. */
  concept?: string;
  /** What the claim is about, for a compare of a workflow's or a step's claims. */
  subject?: { kind: "workflow" | "step"; name: string };
  id: string;
  text: string;
  /** True when the Claim lives in `SEALED_CLAIMS_NAMESPACE`. */
  sealed?: true;
  /** The branch's Concept (or subtree for `scope: "tree"`) reads otherwise than main's (their versions differ). */
  changed: boolean;
  main: CompareSide;
  branch: CompareSide;
  /** The branch against main on this claim: `better` or `worse` only when
   *  two-sided Fisher exact `p < 0.05` (Contract §3); `unmeasured` when either side has none. */
  outcome: CompareOutcome;
  /** Two-sided Fisher exact p-value comparing branch vs main; null when unmeasured. */
  p: number | null;
  /** Raw pass-rate difference (`branchShare - mainShare`); null when unmeasured. */
  shareDelta: number | null;
}

/** One side of a `TestCase` rollup in `compare`. */
export interface CompareCaseSide {
  runs: number;
  passed: number;
  judged: number;
  mean_pass_rate: number | null;
}

/** Per-`TestCase` fractional `pass_rate` rollup in `compare` (Contract §3). */
export interface CompareCase {
  caseId: string;
  workflow: string;
  name?: string;
  main: CompareCaseSide;
  branch: CompareCaseSide;
}

/** Suite-level reward & pooled Fisher rollup in `compare` (Contract §3). */
export interface CompareSuite {
  /** Unweighted mean across measured cases (RL reward). */
  main_pass_rate: number | null;
  branch_pass_rate: number | null;
  delta: number | null;
  passed_main: number;
  judged_main: number;
  passed_branch: number;
  judged_branch: number;
  /** The case runs on each side, and those every verdict on supported. */
  runs_main: number;
  runs_passed_main: number;
  runs_branch: number;
  runs_passed_branch: number;
  /** Two-sided Fisher exact p over the RUNS above (verdicts on one run are
   *  not independent); over the verdicts only when no case ran. */
  p: number | null;
}

/** `compare`: main against a branch over the same claims (item d; Contract §3). */
export interface KnowledgeCompare {
  branch: string;
  /** The side `branch` is read against; absent: main. Its numbers are each claim's `main`. */
  against?: string;
  /** One Concept, or a tree (its root and every Concept under it, on main); neither: every Concept that carries claims. */
  concept?: string;
  tree?: string;
  /** Or a workflow's claims, or a step's. */
  workflow?: string;
  step?: string;
  /** Version scope used: `"node"` (each Concept's own version) unless `"tree"` was asked. */
  scope: ConceptVersionScope;
  claims: CompareClaim[];
  totals: {
    better: number;
    worse: number;
    same: number;
    unmeasured: number;
    main: { supports: number; refutes: number };
    branch: { supports: number; refutes: number };
  };
  cases: CompareCase[];
  suite: CompareSuite;
}

/** What a stretch of turns used (`used`). */
export interface ConceptsUsed {
  /** The turns read. */
  turns: number;
  /** There were more: these are the newest. */
  cut?: true;
  /** A Concept's name → how many of them used it. */
  concepts: Record<string, number>;
}

/** A Concept of a tree (`tree`). */
export interface TreeConcept {
  ref_id: string;
  name: string;
  /** The Concepts of the tree that list it. */
  parents: string[];
}

export interface KnowledgeCapability {
  /** One Concept, by its exact name; null when there is none. */
  page(name: string): Promise<KnowledgePage | null>;
  /** Every Concept of the tree's namespace that carries claims, by name. */
  claims(opts?: { includeSealed?: boolean }): Promise<KnowledgeClaimed[]>;
  /** The Concepts a run opened, by name; null when its log does not say. */
  opened(workflow: string, runId: string): Promise<string[] | null>;
  /** The Concepts used by the assistant's and its jobs' turns that started
   *  after `since` and by `until`: picked for the turn (`context/memory`), or
   *  opened in it, whatever came of the pick. Read off the logs, the newest
   *  `USED_TURNS_SCAN` runs of each. */
  used(q: { since: string; until: string }): Promise<ConceptsUsed>;
  /** The records a dream's run was handed (`dream/changes`), with what each
   *  links to, by ref_id; null when its log has no such step. */
  handed(workflow: string, runId: string): Promise<Set<string> | null>;
  /** The root of the tree a dream's run tends, as its `dream/root` answered;
   *  null when its log has no such step: the run is no dream. */
  tends(workflow: string, runId: string): Promise<string | null>;
  /** A Concept and every one under it; null when there is no such Concept. */
  tree(root: string): Promise<TreeConcept[] | null>;
  addClaim(input: { concept: string; text: string }, by?: { runId?: string }): Promise<{ ok: true; id: string; existing?: true } | { error: string }>;
  addEvidence(input: { claim: string; workflow: string; runId: string; supports: boolean; said: string; by?: string }): Promise<{ ok: true; evidence: string; concept: string } | { error: string }>;
  /** The dream's recent cycles, newest first: its runs that read something
   *  (`cycleOf`), at most `limit`, only one tree's when `tree` is given. */
  cycles(opts?: { limit?: number; tree?: string }): Promise<DreamCycle[]>;
  /** Main against Concept branch `branch` over the same claims: one Concept
   *  (`concept`), a tree (`tree`, its root's name; each Concept's own version
   *  unless `scope: "tree"`, the whole subtree's, which trials record),
   *  or every Concept that carries claims. Each claim's status on both sides,
   *  current-version counts with Clopper–Pearson lower bound, Fisher exact `p`,
   *  per-`TestCase` fractional `pass_rate`, and suite reward rollup. */
  /** `branch` read against `against` (main when absent) over the same claims:
   *  a Concept's, a tree's or every Concept's, or a `workflow`'s or a
   *  `step`'s (specs/EVAL_SPEC.md §5). */
  compare?(input: { branch: string; against?: string; concept?: string; tree?: string; workflow?: string; step?: string; scope?: ConceptVersionScope; works?: number; includeSealed?: boolean }): Promise<KnowledgeCompare | { error: string }>;
  /** The door as a run on a Concept branch has it (src/branches.ts): pages
   *  are the branch's (`namespace`), and so is each claim's status (item
   *  d); a claim added is main's, shared, and evidence is about the run it
   *  cites, on that run's branch. */
  onBranch?(namespace: string): KnowledgeCapability;
  /** The door as a run that replays a past job has it (src/graph/cut.ts):
   *  `page` with what was made before the cut, each claim's status
   *  `unknown`; every claim with its status (`claims`) refused. */
  asOf?(cut: GraphCut): KnowledgeCapability;
}

export interface KnowledgeDeps {
  graph: Pick<GraphBackend, "query" | "namespace" | "dialect">;
  claims: ClaimsAuthoring;
  verifier: Pick<Verifier, "addEvidence">;
  store: Pick<RunStore, "getRunEvents" | "listRuns" | "getRunSummary">;
  /** The Concept branches (src/branches.ts): `compare` refuses one that does not exist. */
  branches?: { get(name: string): Promise<unknown> };
}

/** What a branch's door shares with main's: where it reads, and the per-run claim count. */
interface DoorOn {
  /** The Concept branch it reads on; absent: main. */
  branch?: string;
  /** A run's cut: nothing made after it. */
  cut?: GraphCut;
  /** The graph's own namespace, where the claims and main's tree are. */
  home: string;
  added: Map<string, number>;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

const MEMORY_STEP = "context/memory";
const CHANGES_STEP = "dream/changes";
const ROOT_STEP = "dream/root";

/** Pure: the Concepts a turn used, by name: those picked for it and those it
 *  opened, whether or not anything was picked (no decision model, or a pick
 *  that failed). Null when there is no log to read. */
export function conceptsUsedIn(events: readonly RunEvent[]): string[] | null {
  if (!events.length) return null;
  const picked = events.flatMap((e) => {
    const out = e.type === "step.end" && e.stepType === MEMORY_STEP ? e.output : undefined;
    return isRecord(out) && Array.isArray(out["kept"]) ? out["kept"].filter(isRecord) : [];
  });
  return [...new Set([...picked.flatMap((k) => (k["node_type"] === CONCEPT && typeof k["name"] === "string" ? [k["name"]] : [])), ...(conceptsOpenedIn(events) ?? [])])];
}

/** Pure: the records a run's `dream/changes` handed over, with what each
 *  links to, by ref_id; null when it has no such step. */
export function handedIn(events: readonly RunEvent[]): Set<string> | null {
  const steps = events.filter((e) => e.type === "step.end" && e.stepType === CHANGES_STEP && isRecord(e.output));
  if (!steps.length) return null;
  const list = (o: unknown, k: string) => (isRecord(o) && Array.isArray(o[k]) ? o[k].filter(isRecord) : []);
  const records = steps.flatMap((e) => list(e.output, "read").flatMap((t) => list(t, "records")));
  return new Set(records.flatMap((r) => [r, ...list(r, "links")]).flatMap((n) => (typeof n["ref_id"] === "string" ? [n["ref_id"]] : [])));
}

/** Pure: the root a run's `dream/root` answered with; null when it has no such step. */
export function tendsIn(events: readonly RunEvent[]): string | null {
  const root = events.find((e) => e.type === "step.end" && e.stepType === ROOT_STEP && isRecord(e.output))?.output;
  return isRecord(root) && typeof root["name"] === "string" && root["name"] ? root["name"] : null;
}

/** How many Concepts `claims` reads at once. */
const CLAIMS_AT_ONCE = 8;

/** A claim as a tender (and a keeper) reads it. */
export function claimOf(c: ClaimListing): KnowledgeClaim {
  const l = c.latest;
  return {
    id: c.id,
    text: c.text,
    status: c.status,
    ...(c.count ? { count: c.count } : {}),
    ...(c.speaker ? { speaker: c.speaker } : {}),
    ...(c.sealed ? { sealed: true as const } : {}),
    ...(l ? { latest: { ...(l.content ? { content: l.content } : {}), ...(l.mode ? { mode: l.mode } : {}), ...(l.by ? { by: l.by } : {}) } } : {}),
  };
}

/** One side of a claim as `compare` answers it: the newest `cap` works. */
function sideOf(side: ClaimSide, cap: number, scope: ConceptVersionScope = "node"): CompareSide {
  const work = (e: EvidenceRow): CompareSide["works"][number] => {
    const ver = scope === "tree" ? (e.source?.context?.treeVersion ?? e.about?.content_hash) : e.about?.content_hash;
    return {
      ...(e.source?.run_key ? { workflow: e.source.run_key } : {}),
      ...(e.source?.run_id ? { run: e.source.run_id } : {}),
      ...(ver ? { version: ver } : {}),
      current: side.version !== null && ver === side.version,
      supports: (e.strength ?? 0) > 0,
      ...(e.content ? { content: e.content } : {}),
      ...(typeof e.source?.context?.by === "string" ? { by: e.source.context.by } : {}),
      ...(typeof e.observed_at === "number" ? { at: e.observed_at } : {}),
    };
  };
  return {
    ...(side.version ? { version: side.version } : {}),
    status: side.status.status,
    supports: side.supports,
    refutes: side.refutes,
    count: side.count,
    works: side.works.slice(0, cap).map(work),
  };
}

/** The branch against main on one claim: `better` or `worse` only when a
 *  two-sided Fisher exact test on the two sides' current counts is under 0.05
 *  (`plans/claim-trials.md` §2; Contract §3). Either side with none: `unmeasured`. */
export function outcomeOf(main: Pick<ClaimSide, "supports" | "refutes">, branch: Pick<ClaimSide, "supports" | "refutes">): CompareClaim["outcome"] {
  return compareClaimStats(
    { passed: main.supports, judged: main.supports + main.refutes },
    { passed: branch.supports, judged: branch.supports + branch.refutes },
  ).outcome;
}

/** Pure: compute per-`TestCase` fractional `pass_rate` rollups and suite-level
 *  reward + pooled Fisher exact `p` from current-version verdicts (Contract §3). */
export function rollupCasesAndSuite(input: {
  mainVerdicts: readonly CaseRunVerdict[];
  branchVerdicts: readonly CaseRunVerdict[];
  caseMeta: ReadonlyMap<string, { workflow: string; name?: string }>;
  totals: { passed_main: number; judged_main: number; passed_branch: number; judged_branch: number };
}): { cases: CompareCase[]; suite: CompareSuite } {
  const summarize = (verdicts: readonly CaseRunVerdict[]): CompareCaseSide => {
    const byRun = new Map<string, { passed: number; judged: number }>();
    for (const v of verdicts) {
      const cur = byRun.get(v.runId) ?? { passed: 0, judged: 0 };
      cur.judged++;
      if (v.supports) cur.passed++;
      byRun.set(v.runId, cur);
    }
    const runs = [...byRun.values()].filter((r) => r.judged > 0);
    const passed = runs.reduce((acc, r) => acc + r.passed, 0);
    const judged = runs.reduce((acc, r) => acc + r.judged, 0);
    const mean_pass_rate = runs.length > 0 ? runs.reduce((acc, r) => acc + r.passed / r.judged, 0) / runs.length : null;
    return { runs: runs.length, passed, judged, mean_pass_rate };
  };

  const mainByCase = new Map<string, CaseRunVerdict[]>();
  const branchByCase = new Map<string, CaseRunVerdict[]>();
  const ids = new Set<string>(input.caseMeta.keys());
  for (const v of input.mainVerdicts) {
    ids.add(v.caseId);
    const list = mainByCase.get(v.caseId);
    if (list) list.push(v);
    else mainByCase.set(v.caseId, [v]);
  }
  for (const v of input.branchVerdicts) {
    ids.add(v.caseId);
    const list = branchByCase.get(v.caseId);
    if (list) list.push(v);
    else branchByCase.set(v.caseId, [v]);
  }

  const cases: CompareCase[] = [...ids].sort().map((caseId) => {
    const mainV = mainByCase.get(caseId) ?? [];
    const branchV = branchByCase.get(caseId) ?? [];
    const meta = input.caseMeta.get(caseId);
    const workflow = meta?.workflow ?? mainV[0]?.workflow ?? branchV[0]?.workflow ?? "";
    return {
      caseId,
      workflow,
      ...(meta?.name ? { name: meta.name } : {}),
      main: summarize(mainV),
      branch: summarize(branchV),
    };
  });

  const measuredMain = cases.filter((c) => c.main.mean_pass_rate !== null);
  const measuredBranch = cases.filter((c) => c.branch.mean_pass_rate !== null);
  const { passed_main, judged_main, passed_branch, judged_branch } = input.totals;
  const main_pass_rate =
    measuredMain.length > 0
      ? measuredMain.reduce((acc, c) => acc + c.main.mean_pass_rate!, 0) / measuredMain.length
      : cases.length === 0 && judged_main > 0
        ? passed_main / judged_main
        : null;
  const branch_pass_rate =
    measuredBranch.length > 0
      ? measuredBranch.reduce((acc, c) => acc + c.branch.mean_pass_rate!, 0) / measuredBranch.length
      : cases.length === 0 && judged_branch > 0
        ? passed_branch / judged_branch
        : null;
  const delta = main_pass_rate !== null && branch_pass_rate !== null ? branch_pass_rate - main_pass_rate : null;
  // The suite's p counts RUNS, not verdicts: the claims that judge one run
  // judge the same work, so their verdicts are not independent trials. A run
  // passed when every verdict on it did. Verdicts only when no case was run.
  const runsOf = (verdicts: readonly CaseRunVerdict[]) => {
    const byRun = new Map<string, boolean>();
    for (const v of verdicts) byRun.set(v.runId, (byRun.get(v.runId) ?? true) && v.supports);
    return { runs: byRun.size, passed: [...byRun.values()].filter(Boolean).length };
  };
  const mainRuns = runsOf(input.mainVerdicts);
  const branchRuns = runsOf(input.branchVerdicts);
  const p =
    mainRuns.runs && branchRuns.runs
      ? fisherExactTwoSided(mainRuns.passed, mainRuns.runs, branchRuns.passed, branchRuns.runs)
      : fisherExactTwoSided(passed_main, judged_main, passed_branch, judged_branch);

  return {
    cases,
    suite: {
      main_pass_rate,
      branch_pass_rate,
      delta,
      passed_main,
      judged_main,
      passed_branch,
      judged_branch,
      runs_main: mainRuns.runs,
      runs_passed_main: mainRuns.passed,
      runs_branch: branchRuns.runs,
      runs_passed_branch: branchRuns.passed,
      p,
    },
  };
}

/** The standard check: the ROOT run of a work that opened the page, handed
 *  to the judge, which reads the whole work off its bag (src/work.ts). */
export function conceptCheckSpec(claim: string) {
  return {
    type: "subflow",
    name: "judge",
    config: {
      workflow: CONCEPT_CHECK_WORKFLOW,
      input: {
        claim,
        concept: "{{ input.concept }}",
        request: "{{ input.input }}",
        output: "{{ input.output }}",
        error: "{{ input.error }}",
        concepts: "{{ input.concepts }}",
      },
    },
  };
}

/** A page as a section of a prompt. */
export function renderKnowledgePage(p: KnowledgePage): string {
  return [
    `CONCEPT "${p.name}" (ref_id ${p.ref_id})${p.parents.length ? ` — under ${p.parents.map((n) => `"${n}"`).join(", ")}` : " — a root"}`,
    `description: ${p.description ?? "(none)"}`,
    "docs:",
    ...(p.docs || "(empty)").split("\n").map((l) => `  | ${l}`),
    ...(p.docs_truncated ? ["  | […cut]"] : []),
    ...(p.work ? [`work: ${renderWork(p.work)}`] : []),
    p.children.length ? "Concepts under it:" : "Concepts under it: none",
    ...p.children.map((c) => `  - ${c.name}${c.description ? ` — ${c.description}` : ""}${c.has_claims ? " [has claims]" : ""}${c.work ? ` · ${renderWork(c.work)}` : ""}`),
    p.claims.length ? "claims on it:" : "claims on it: none",
    ...p.claims.map((c) => `  - ${c.id} [${c.status}] "${c.text}"${c.latest?.content ? ` — latest: ${c.latest.content}` : ""}`),
  ].join("\n");
}

export function createKnowledge(deps: KnowledgeDeps, on: DoorOn = { home: deps.graph.namespace, added: new Map() }): KnowledgeCapability {
  const { graph, claims } = deps;
  const { added } = on;
  /** Where a claim's status is read: this door's branch, else main. */
  const where = on.branch ? { branch: on.branch } : {};

  /** A tree in namespace `ns`, by its root's name: the root and every page
   *  under it (`PARENT_OF`, one read per level); null when there is no such
   *  page. */
  async function treeOf(root: string, ns: string): Promise<TreeConcept[] | null> {
    const d = graph.dialect;
    const row = (r: Record<string, unknown>, parents: string[]): TreeConcept => ({ ref_id: String(r["ref"]), name: String(r["name"]), parents });
    const [top] = await graph.query(
      `MATCH ${d.node("p", CONCEPT, { namespace: "$ns", name: "$name" })} WHERE ${d.live("p")} RETURN p.ref_id AS ref, p.name AS name LIMIT 1`,
      { ns, name: root },
    );
    if (!top || typeof top["ref"] !== "string") return null;
    const seen = new Map<string, TreeConcept>([[top["ref"], row(top, [])]]);
    for (let level = [top["ref"]]; level.length; ) {
      const rows = await graph.query(
        `MATCH ${d.node("p", CONCEPT)}-[r:\`${PARENT_OF}\`]->${d.node("c", CONCEPT, { namespace: "$ns" })}
         WHERE p.ref_id IN $refs AND ${d.edgeLive("r")} AND ${d.live("c")} RETURN p.ref_id AS parent, c.ref_id AS ref, c.name AS name`,
        { ns, refs: level },
      );
      level = [];
      for (const r of rows) {
        const parent = seen.get(String(r["parent"]))!;
        const known = seen.get(String(r["ref"]));
        if (known) {
          known.parents.push(parent.name);
          continue;
        }
        const c = row(r, [parent.name]);
        seen.set(c.ref_id, c);
        level.push(c.ref_id);
      }
    }
    return [...seen.values()];
  }

  const whole: KnowledgeCapability = {
    onBranch(namespace) {
      const branch = namespace.replace(/^branch-/, "");
      if (on.branch === branch) return door;
      if (on.branch) throw new Error(`this run is on Concept branch "${on.branch}", and stays on it`);
      return createKnowledge({ ...deps, graph: { ...graph, query: graph.query.bind(graph), namespace } }, { ...on, branch });
    },

    asOf: (cut) => (on.cut ? door : createKnowledge(deps, { ...on, cut })),

    async page(name) {
      const d = graph.dialect;
      const cut = cutSql(d.kind, on.cut);
      const [node] = await graph.query(
        `MATCH ${d.node("p", CONCEPT, { namespace: "$ns", name: "$name" })} WHERE ${d.live("p")}${cut.node("p")}
         RETURN p.ref_id AS ref_id, p.name AS name, p.description AS description, p.docs AS docs LIMIT 1`,
        { ns: graph.namespace, name, ...cut.params },
      );
      if (!node || typeof node["ref_id"] !== "string") return null;
      const ref = node["ref_id"];
      const subject = { kind: "concept" as const, name };
      const [children, parents, claimed, held] = await Promise.all([
        graph.query(
          `MATCH ${d.node("p", CONCEPT, { ref_id: "$ref" })}-[r:\`${PARENT_OF}\`]->${d.node("c", CONCEPT)}
           WHERE ${d.edgeLive("r")} AND ${d.live("c")}${cut.node("c")}${cut.edge("r")} RETURN c.ref_id AS ref, c.name AS name, c.description AS description`,
          { ref, ...cut.params },
        ),
        graph.query(
          `MATCH ${d.node("q", CONCEPT)}-[r:\`${PARENT_OF}\`]->${d.node("p", CONCEPT, { ref_id: "$ref" })}
           WHERE ${d.edgeLive("r")} AND ${d.live("q")}${cut.node("q")}${cut.edge("r")} RETURN q.name AS name`,
          { ref, ...cut.params },
        ),
        claims.reader.claimedSubjects("concept", on.cut ? { cut: on.cut } : {}),
        on.cut
          ? claims.reader.claimsFor(subject, { cut: on.cut }).then((rows) => rows.map((c): KnowledgeClaim => ({ id: c.id, text: c.claim_text, status: "unknown", ...(c.speaker_name ? { speaker: c.speaker_name } : {}) })))
          : claims.listClaims(subject, where).then((listed) => ("ok" in listed ? listed.claims.map(claimOf) : [])),
      ]);
      const has = new Set(claimed);
      // What the page and each page under it link to, each record with its own times.
      const linked = new Map<string, Map<string, { type?: string; at?: Record<string, unknown> }>>();
      for (const r of await graph.query(
        `MATCH ${d.node("c", CONCEPT)}-[r:\`${ABOUT}\`]->(t)
         WHERE c.ref_id IN $refs AND ${d.edgeLive("r")} AND ${d.live("t")}${cut.node("t")}${cut.edge("r")}
         RETURN c.ref_id AS concept, t.ref_id AS ref, ${d.typeOf("t")} AS type, ${d.project("t", WORK_TIMES)} AS at`,
        { refs: [ref, ...children.map((r) => String(r["ref"]))], ...cut.params },
      )) {
        const of = linked.get(String(r["concept"])) ?? new Map();
        of.set(String(r["ref"]), { type: typeValue(r["type"]), at: isRecord(r["at"]) ? r["at"] : undefined });
        linked.set(String(r["concept"]), of);
      }
      const work = (concept: string) => {
        const w = workOf([...(linked.get(concept)?.values() ?? [])]);
        return w ? { work: w } : {};
      };
      const docs = text(node["docs"]) ?? "";
      const description = text(node["description"]);
      return {
        ref_id: ref,
        name: String(node["name"]),
        ...(description ? { description } : {}),
        docs: docs.length > KNOWLEDGE_DOCS_MAX ? docs.slice(0, KNOWLEDGE_DOCS_MAX) : docs,
        ...(docs.length > KNOWLEDGE_DOCS_MAX ? { docs_truncated: true as const } : {}),
        parents: parents.map((r) => String(r["name"])).sort(),
        children: children
          .map((r) => {
            const child = String(r["name"]);
            const line = text(r["description"]);
            return { name: child, ...(line ? { description: line } : {}), ...(has.has(child) ? { has_claims: true as const } : {}), ...work(String(r["ref"])) };
          })
          .sort((a, b) => a.name.localeCompare(b.name)),
        claims: held,
        ...work(ref),
      };
    },

    async claims(opts = {}) {
      if (on.cut) throw new Error(pastTestRefusal("knowledge/claims", "knowledge/page reads one Concept with its claims"));
      const sealed = opts.includeSealed ? { includeSealed: true } : {};
      const names = await claims.reader.claimedSubjects("concept", sealed);
      const out: KnowledgeClaimed[] = [];
      for (let i = 0; i < names.length; i += CLAIMS_AT_ONCE) {
        const read = await Promise.all(
          names.slice(i, i + CLAIMS_AT_ONCE).map(async (concept) => {
            const subject = { kind: "concept" as const, name: concept };
            const [ref, listed] = await Promise.all([
              on.branch ? claims.reader.pageOn(concept, on.branch) : claims.reader.subjectRefId(toSubjectRef(subject)),
              claims.listClaims(subject, { ...where, ...sealed }),
            ]);
            return ref && "ok" in listed && listed.claims.length ? { concept, ref_id: ref, claims: listed.claims.map(claimOf) } : null;
          }),
        );
        for (const r of read) if (r) out.push(r);
      }
      return out;
    },

    async opened(workflow, runId) {
      return conceptsOpenedIn(await deps.store.getRunEvents(workflow, runId).catch(() => []));
    },

    async handed(workflow, runId) {
      return handedIn(await deps.store.getRunEvents(workflow, runId).catch(() => []));
    },

    async tends(workflow, runId) {
      return tendsIn(await deps.store.getRunEvents(workflow, runId).catch(() => []));
    },

    async used({ since, until }) {
      const out: ConceptsUsed = { turns: 0, concepts: {} };
      const after = Date.parse(since);
      const by = Date.parse(until);
      for (const workflow of MEMORY_WORKFLOWS) {
        let read = 0;
        for (const id of await deps.store.listRuns(workflow)) {
          const summary = await deps.store.getRunSummary(workflow, id).catch(() => null);
          if (!summary) continue; // in flight
          const at = Date.parse(summary.startedAt);
          if (at <= after) break; // newest first
          // A trial's turn is no use of the tree: it is a case run again. A
          // branch's turn read that branch's tree.
          if (at > by || summary.trial || (summary.branch && summary.branch !== on.branch)) continue;
          if (read++ === USED_TURNS_SCAN) {
            out.cut = true;
            break;
          }
          const names = conceptsUsedIn(await deps.store.getRunEvents(workflow, id).catch(() => []));
          if (!names) continue;
          out.turns++;
          for (const name of names) out.concepts[name] = (out.concepts[name] ?? 0) + 1;
        }
      }
      return out;
    },

    tree: (root) => treeOf(root, graph.namespace),

    async cycles(opts = {}) {
      const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
      const out: DreamCycle[] = [];
      for (const id of (await deps.store.listRuns(DREAM_WORKFLOW)).slice(0, DREAM_CYCLES_SCAN)) {
        const summary = await deps.store.getRunSummary(DREAM_WORKFLOW, id).catch(() => null);
        const cycle = summary ? cycleOf(summary) : null;
        if (!cycle || (opts.tree && cycle.tree !== opts.tree)) continue;
        out.push(cycle);
        if (out.length >= limit) break;
      }
      return out;
    },

    async addClaim(input, by = {}) {
      const sentence = input.text?.trim() ?? "";
      if (!sentence) return { error: "text is empty: a claim is ONE sentence that should hold from now on" };
      // The sentence is written into the check's config, which is a template.
      if (sentence.includes("{{")) return { error: "a claim's text may not contain {{ — write the rule in plain words" };
      const subject = { kind: "concept" as const, name: input.concept };
      const have = await claims.listClaims(subject);
      // Claims are shared (ruling 4): one is about main's page of that name,
      // whichever side wrote it. A page made on the branch has none yet.
      if (!("ok" in have)) {
        return on.branch && !(await claims.reader.subjectRefId(subject))
          ? { error: `"${input.concept}" is a Concept of branch "${on.branch}" alone: a claim is about main's Concept of a name, and main has none of this one — put the rule on a Concept main has too` }
          : have;
      }
      const same = have.claims.find((c) => c.text.trim() === sentence);
      if (same) return { ok: true, id: same.id, existing: true };
      const key = by.runId ?? "";
      if ((added.get(key) ?? 0) >= KNOWLEDGE_CLAIMS_PER_RUN) {
        return { error: `this run has already added ${KNOWLEDGE_CLAIMS_PER_RUN} claims, the most one run may: the rest wait for the next` };
      }
      const made = await claims.addClaim({ subjects: [subject], text: sentence, checks: [conceptCheckSpec(sentence)] }, TENDER);
      if (!("ok" in made)) return made;
      added.set(key, (added.get(key) ?? 0) + 1);
      return { ok: true, id: made.id };
    },

    async compare(input) {
      const branch = input.branch;
      if (!branch || (deps.branches && !(await deps.branches.get(branch)))) return { error: `no Concept branch "${branch}" — GET /branches lists them` };
      const against = input.against;
      if (against && deps.branches && !(await deps.branches.get(against))) return { error: `no Concept branch "${against}" — GET /branches lists them` };
      if (against === branch) return { error: "a compare reads two sides: name another branch to read it against, or none for main" };
      if ([input.concept, input.tree, input.workflow, input.step].filter(Boolean).length > 1) return { error: "name one of a concept, a tree, a workflow or a step" };
      // A tree's whole-tree version is an eval's measure (a trial records it):
      // a compare reads it when asked for (`scope: "tree"`), and a tree's
      // compare otherwise reads each Concept's own, as ordinary runs record.
      const scope: ConceptVersionScope = input.scope ?? "node";
      const sealed = input.includeSealed ? { includeSealed: true } : {};
      const claimed = await claims.reader.claimedSubjects("concept", sealed);
      let names = claimed;
      if (input.concept) names = claimed.filter((n) => n === input.concept);
      else if (input.tree) {
        const tree = await treeOf(input.tree, on.home);
        if (!tree) return { error: `no Concept "${input.tree}" on main` };
        const under = new Set(tree.map((c) => c.name));
        names = claimed.filter((n) => under.has(n));
      }
      const cap = Math.max(1, Math.min(Math.trunc(input.works ?? COMPARE_WORKS), 50));
      const out: CompareClaim[] = [];
      const mainVerdicts: CaseRunVerdict[] = [];
      const branchVerdicts: CaseRunVerdict[] = [];
      const claimIds: string[] = [];
      const sides = { ...sealed, scope, ...(against ? { against } : {}) };
      type Rows = Awaited<ReturnType<typeof claims.reader.compareFor>>;
      const take = (rows: Rows, about: Pick<CompareClaim, "concept" | "subject">) => {
        for (const r of rows) {
          claimIds.push(r.claim.id);
          mainVerdicts.push(...r.main.caseVerdicts);
          branchVerdicts.push(...r.branch.caseVerdicts);
          const stats = compareClaimStats(r.main.count, r.branch.count);
          out.push({
            ...about,
            id: r.claim.id,
            text: r.claim.claim_text,
            ...(r.claim.sealed ? { sealed: true as const } : {}),
            changed: r.main.version !== r.branch.version,
            main: sideOf(r.main, cap, scope),
            branch: sideOf(r.branch, cap, scope),
            outcome: stats.outcome,
            p: stats.p,
            shareDelta: stats.shareDelta,
          });
        }
      };
      // A workflow's or a step's claims: what a run does, the same version on both sides.
      if (input.workflow) take(await claims.reader.compareFor({ kind: "workflow", name: input.workflow }, branch, cap, sides), { subject: { kind: "workflow", name: input.workflow } });
      else if (input.step) take(await claims.reader.compareFor({ kind: "step", type: input.step }, branch, cap, sides), { subject: { kind: "step", name: input.step } });
      else
        for (let i = 0; i < names.length; i += CLAIMS_AT_ONCE) {
          const read = await Promise.all(
            names
              .slice(i, i + CLAIMS_AT_ONCE)
              .map((concept) => claims.reader.compareFor({ kind: "concept", name: concept }, branch, cap, sides).then((rows) => ({ concept, rows }))),
          );
          for (const { concept, rows } of read) take(rows, { concept });
        }
      // Look up TestCase metadata (workflow + name) for cases linked to compared claims or seen in verdicts.
      const caseMeta = new Map<string, { workflow: string; name?: string }>();
      for (let i = 0; i < claimIds.length; i += CLAIMS_AT_ONCE) {
        const linked = await Promise.all(claimIds.slice(i, i + CLAIMS_AT_ONCE).map((id) => claims.reader.testCasesFor(id, sealed)));
        for (const rows of linked) {
          for (const t of rows) {
            if (!caseMeta.has(t.id)) caseMeta.set(t.id, { workflow: t.workflow, ...(t.name ? { name: t.name } : {}) });
          }
        }
      }
      const extraIds = [...new Set([...mainVerdicts, ...branchVerdicts].map((v) => v.caseId))].filter((id) => !caseMeta.has(id));
      if (extraIds.length) {
        for (const [id, t] of await claims.reader.testCasesByIds(extraIds)) {
          caseMeta.set(id, { workflow: t.workflow, ...(t.name ? { name: t.name } : {}) });
        }
      }

      const sum = (side: "main" | "branch", k: "supports" | "refutes") => out.reduce((n, c) => n + c[side][k], 0);
      const passed_main = sum("main", "supports");
      const refutes_main = sum("main", "refutes");
      const passed_branch = sum("branch", "supports");
      const refutes_branch = sum("branch", "refutes");
      const { cases, suite } = rollupCasesAndSuite({
        mainVerdicts,
        branchVerdicts,
        caseMeta,
        totals: {
          passed_main,
          judged_main: passed_main + refutes_main,
          passed_branch,
          judged_branch: passed_branch + refutes_branch,
        },
      });
      return {
        branch,
        ...(against ? { against } : {}),
        ...(input.concept ? { concept: input.concept } : {}),
        ...(input.tree ? { tree: input.tree } : {}),
        ...(input.workflow ? { workflow: input.workflow } : {}),
        ...(input.step ? { step: input.step } : {}),
        scope,
        claims: out,
        totals: {
          better: out.filter((c) => c.outcome === "better").length,
          worse: out.filter((c) => c.outcome === "worse").length,
          same: out.filter((c) => c.outcome === "same").length,
          unmeasured: out.filter((c) => c.outcome === "unmeasured").length,
          main: { supports: passed_main, refutes: refutes_main },
          branch: { supports: passed_branch, refutes: refutes_branch },
        },
        cases,
        suite,
      };
    },

    async addEvidence(input) {
      const said = input.said?.trim() ?? "";
      if (!said) return { error: "said is empty: the evidence is the person's own words" };
      const about = (await claims.reader.subjectsOf(input.claim)).map((s) => s.subject).find((s): s is { kind: "concept"; name: string } => s.kind === "concept");
      if (!about) return { error: `claim "${input.claim}" is not about a Concept: this records what was said about a Concept's claims only` };
      const r = await deps.verifier.addEvidence({
        claim: input.claim,
        name: input.workflow,
        runId: input.runId,
        supports: input.supports,
        content: said,
        subject: about,
        by: input.by?.trim() || "person",
        mode: "asserted",
      });
      if (!("ok" in r)) {
        return { error: `${r.error}. What a person said is evidence only about a run that OPENED "${about.name}": when the run never opened the Concept, record nothing and let the claim stand` };
      }
      return { ok: true, evidence: r.evidence, concept: about.name };
    },
  };
  // A run that replays a past job writes nothing.
  const door = on.cut ? readsOnly(whole, ["onBranch", "asOf", "page", "claims", "opened", "cycles", "compare"]) : whole;
  return door;
}
