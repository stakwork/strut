// A Concept's CHECKS and TESTS as the page shows them — pure, no React
// (tested in src/apps/knowledge.test.ts). A check is a claim on the page
// with the cases that test it; a test is two wordings of the page, each
// with every check's verdicts on it (`knowledge/checks`, src/trials.ts).

import { lineDiff } from "@strut/kit/folds";
import type { PageClaim } from "./learning";

/** One input a check is tested with: a workflow and its input. `id`: the
 *  TestCase it is, which several checks may share (none on a new one). */
export interface Case {
  id?: string;
  workflow: string;
  input: Record<string, unknown>;
  /** A case made from a past job: passed back as it came, so the case stays that job's. */
  source?: CaseSource;
}

/** Where a past job's case came from (src/claims-schemas.ts `caseSourceSchema`). */
export interface CaseSource {
  job: string;
  cut: string;
  repos: Array<{ url: string; commit: string }>;
  marks: string[];
  original: { costUsd?: number; ms?: number; deliverables: string[] };
}

/** A job as `job/list` lists it, for the past-job picker. */
export interface PastJob {
  job: string;
  title?: string;
  whose?: string;
  usedAt?: string;
}

/** The jobs to pick a past job from: the viewer's own first, each group as listed (newest-used first). */
export function pastJobsOf(jobs: readonly PastJob[]): PastJob[] {
  const trial = (j: PastJob) => j.job.startsWith("trial-");
  const mine = jobs.filter((j) => !trial(j) && j.whose === "yours");
  return [...mine, ...jobs.filter((j) => !trial(j) && j.whose !== "yours")];
}

/** A past job in the picker: its title, and whose when it is not the viewer's. */
export function pastJobLabel(j: PastJob): string {
  const name = j.title?.trim() || j.job;
  return j.whose && j.whose !== "yours" ? `${name} (${j.whose})` : name;
}

/** What happened the first time, under a past job's case: "First time: 14 min · $1.20 · 2 deliverables". */
export function firstTimeWords(source: Pick<CaseSource, "original">): string {
  const o = source.original;
  const parts = [
    ...(typeof o.ms === "number" ? [durationWords(o.ms)] : []),
    ...(typeof o.costUsd === "number" ? [costWords(o.costUsd)] : []),
    ...(o.deliverables.length ? [o.deliverables.length === 1 ? "1 deliverable" : `${o.deliverables.length} deliverables`] : []),
  ];
  return parts.length ? `First time: ${parts.join(" · ")}` : "";
}

/** One verdict: a run the check's judge read. */
export interface Sample {
  run: string;
  workflow?: string;
  supports: boolean;
  /** What the judge saw, in a line. */
  content?: string;
  at?: number;
  /** A trial's: the case it replayed, by its id. */
  case?: string;
  trial?: true;
  /** A trial's: how long its run took (milliseconds) and what its model calls cost (dollars). */
  ms?: number;
  cost?: number;
}

export interface Check extends PageClaim {
  cases: Case[];
  /** Its verdicts on the page's wording now, oldest first: on the pages under
   *  it as they are now too, when it has some (`ChecksView.byTree`). */
  samples: Sample[];
}

/** One wording of a test, with each check's verdicts on it, by check id. */
export interface TestSide {
  version: string;
  docs: string;
  samples: Record<string, Sample[]>;
}

/** A test's two wordings, by whose each is: the page's, or the other. */
export type Side = "page" | "change";

export interface PageTest {
  id: string;
  at: string;
  by?: string;
  page: TestSide;
  change: TestSide;
  /** One of its two wordings is the page now. */
  live: boolean;
  /** The wording the test tried (the other is what it was tried against): `page` once it was used. */
  tried?: Side;
  /** A test of past jobs: its replays judged in pairs, a row per case. */
  pairs?: PairsView;
}

/** A replay's deliverable, as the judge saw it. */
export interface Deliverable {
  text?: string;
  artifacts: Array<{ title?: string; kind?: string; path?: string; url?: string; app?: string }>;
  held: Array<{ kind: "push" | "pull-request"; branch?: string; title?: string; message?: string }>;
  notes: Array<{ kind: "asked" | "proposal"; question?: string; title?: string; answer: string }>;
}

/** The change's tally over some pairs: `base` is the page before, `change` after. */
export interface PairTally {
  wins: number;
  losses: number;
  same: number;
  contaminated: number;
  p?: number;
  median: { costUsd: { base?: number; change?: number }; ms: { base?: number; change?: number } };
}

export interface PairVerdict {
  pair: number;
  better: "base" | "change" | "same";
  reasons: [string, string];
  contaminated?: "base" | "change" | "both";
  cost: { base: number; change: number };
  ms: { base: number; change: number };
  deliverables: { base: Deliverable; change: Deliverable };
}

export interface PairsView {
  cases: Array<{ case: string; request?: string; tally: PairTally; pairs: PairVerdict[] }>;
  overall: PairTally;
  waiting: number;
}

/** One side's median time and cost: "14 min · $0.66", or "—". */
export function medianWords(t: PairTally, side: "base" | "change"): string {
  const ms = t.median.ms[side];
  const cost = t.median.costUsd[side];
  return ms === undefined && cost === undefined ? "—" : [ms !== undefined ? durationWords(ms) : "", cost !== undefined ? costWords(cost) : ""].filter(Boolean).join(" · ");
}

export interface Batch {
  id: string;
  test?: string;
  claim?: string;
  total: number;
  done: number;
  errors: string[];
}

export interface ChecksView {
  concept: string;
  ref_id: string;
  version: string;
  /** It has pages under it, so its checks count runs on it and on them as
   *  they are now: an edit to one starts a fresh count. */
  byTree?: true;
  docs: string;
  fromGit?: { set: string; checkout?: string; why?: string };
  checks: Check[];
  tests: PageTest[];
  running: Batch[];
  /** The last run left samples with no verdict: how many and why, in a line. */
  problem?: string;
  /** Of those, the samples whose run never opened the concept, by case id. */
  unopened?: Record<string, number>;
}

/** The most dots a row draws: the newest. The rest are a count to their left. */
export const DOTS_MAX = 10;

/** The newest `max` of a row's samples, and how many earlier ones are not drawn. */
export function capped<T>(samples: readonly T[], max = DOTS_MAX): { more: number; shown: T[] } {
  const more = Math.max(0, samples.length - max);
  return { more, shown: samples.slice(more) };
}

export function tally(samples: readonly Pick<Sample, "supports">[]): { passed: number; judged: number } {
  return { passed: samples.filter((s) => s.supports).length, judged: samples.length };
}

/** "14 of 16 passed", or that nothing ran. */
export function tallyWords(samples: readonly Pick<Sample, "supports">[]): string {
  const { passed, judged } = tally(samples);
  return judged ? `${passed} of ${judged} passed` : "Not run yet";
}

/** What a check's count is on, after "14 of 16 passed": the concept, and the
 *  ones under it when it counts by them. */
export function countedOn(view: Pick<ChecksView, "byTree">): string {
  return view.byTree ? "on the concept and those under it" : "on the concept";
}

/** What the runs behind some verdicts took and cost, on average: each run
 *  once, however many checks judged it. Null when none says (no trial's). */
export function spendOf(samples: readonly Pick<Sample, "run" | "ms" | "cost">[]): { runs: number; ms: number; cost: number } | null {
  const runs = new Map<string, { ms: number; cost: number }>();
  for (const s of samples) if (typeof s.ms === "number") runs.set(s.run, { ms: s.ms, cost: s.cost ?? 0 });
  if (!runs.size) return null;
  const all = [...runs.values()];
  return { runs: all.length, ms: all.reduce((t, r) => t + r.ms, 0) / all.length, cost: all.reduce((t, r) => t + r.cost, 0) / all.length };
}

/** "45 s", "14 min", "1 h 5 min". */
export function durationWords(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
}

/** "$0.66", "under $0.01", "$0" when nothing called a model. */
export function costWords(cost: number): string {
  if (cost <= 0) return "$0";
  return cost < 0.005 ? "under $0.01" : `$${cost.toFixed(2)}`;
}

/** "14 min · $0.66" for one run, "… a run" for the average of several; "" when nothing says. */
export function spendWords(samples: readonly Pick<Sample, "run" | "ms" | "cost">[]): string {
  const s = spendOf(samples);
  return s ? `${durationWords(s.ms)} · ${costWords(s.cost)}${s.runs > 1 ? " a run" : ""}` : "";
}

/** Every check's verdicts on one wording of a test. */
export function allSamples(side: Pick<TestSide, "samples">): Sample[] {
  return Object.values(side.samples).flat();
}

/** Which wording did better: the share of verdicts that passed on each. `none` while a side has no verdict. */
export type Outcome = "page" | "same" | "change" | "none";

export function outcomeOf(page: readonly Pick<Sample, "supports">[], change: readonly Pick<Sample, "supports">[]): Outcome {
  const p = tally(page);
  const c = tally(change);
  if (!p.judged || !c.judged) return "none";
  // p.passed / p.judged against c.passed / c.judged, without dividing.
  const diff = p.passed * c.judged - c.passed * p.judged;
  return diff > 0 ? "page" : diff < 0 ? "change" : "same";
}

/**
 * How a test is drawn: one card for a change being tried and for one that
 * made the page. Two wordings that differ only by lines one has and the
 * other lacks are a PIECE, drawn from the wording without it to the one with
 * it, so the piece always reads as added, whichever side the page is: a piece
 * of the page taken out to test it (every seeded page's tests) and a piece
 * tried on it look alike. Any other two are a REWORDING, drawn in the order
 * the test tried them. The rows follow the diff, so they never move: the
 * page is a badge on its own row, and using the other wording moves only it.
 */
export interface Drawn {
  piece: boolean;
  /** The side drawn first (the diff's before), then second. */
  order: [Side, Side];
  labels: [string, string];
}

export function drawnOf(test: Pick<PageTest, "page" | "change" | "tried">): Drawn {
  const ops = new Set(lineDiff(test.page.docs, test.change.docs).map((l) => l.op));
  const piece = !(ops.has("add") && ops.has("del"));
  // A piece the change takes out is the page's: the change, without it, first.
  const first: Side = piece ? (ops.has("del") ? "change" : "page") : test.tried === "page" ? "change" : "page";
  return { piece, order: [first, first === "page" ? "change" : "page"], labels: piece ? ["Without it", "With it"] : ["Before", "After"] };
}

/** What a test found, in the words of its rows; `good` when the second row (with it, after) did better. Null while a side has no verdict. */
export function verdictOf(drawn: Drawn, outcome: Outcome): { words: string; good?: boolean } | null {
  if (outcome === "none") return null;
  if (outcome === "same") return { words: "No difference" };
  const good = outcome === drawn.order[1];
  return { words: drawn.piece ? (good ? "It helps" : "It hurts") : good ? "After is better" : "Before is better", good };
}

/** The button that puts the other wording on the page, in the card's words; null unless the other wording did better. */
export function useLabel(drawn: Drawn, outcome: Outcome): string | null {
  if (outcome !== "change") return null;
  if (!drawn.piece) return "Use it";
  return drawn.order[1] === "change" ? "Put it in" : "Take it out";
}

/** A case in a line: the one thing it says, else its `prompt` (a job's `{ kind, prompt }` reads as the prompt), else its input as it is. */
export function caseLabel(c: Pick<Case, "input">): string {
  const values = Object.values(c.input ?? {});
  if (values.length === 1 && typeof values[0] === "string") return values[0];
  if (typeof c.input?.["prompt"] === "string") return c.input["prompt"];
  return JSON.stringify(c.input ?? {});
}

/** The field a case's message goes in: the one string field the check's cases use, `prompt` when there is none to copy. */
function messageField(cases: readonly Case[]): string {
  for (const c of cases) {
    const keys = Object.keys(c.input ?? {});
    if (keys.length === 1 && typeof c.input[keys[0]!] === "string") return keys[0]!;
  }
  return "prompt";
}

/** The workflow a new case of `check` runs: its own cases', else another check's on the page. */
export function workflowFor(check: Pick<Check, "cases">, others: readonly Pick<Check, "cases">[] = []): string | undefined {
  return check.cases[0]?.workflow ?? others.find((o) => o.cases.length)?.cases[0]!.workflow;
}

/** The workflow whose input names the kind of work, by the name of its page (`input.kind`: the job opens with it). */
const JOB = "job";

/**
 * A message as a new case of `check`, shaped like the ones it has; null
 * without a message or a workflow. A JOB's case keeps the kind the cases
 * already run as (this check's, else another's on the page), and the first
 * runs as the page's own kind (`concept`): a check judges only work that
 * opened its page, and a job opens its kind's page, so a job with no kind
 * would never be judged.
 */
export function caseFor(
  check: Pick<Check, "cases">,
  message: string,
  workflow: string | undefined,
  concept?: string,
  others: readonly Pick<Check, "cases">[] = [],
): Case | null {
  const text = message.trim();
  const flow = workflow?.trim();
  if (!text || !flow) return null;
  const field = messageField(check.cases);
  if (flow !== JOB) return { workflow: flow, input: { [field]: text } };
  const kind = [...check.cases, ...others.flatMap((o) => o.cases)].find((c) => c.workflow === JOB && typeof c.input?.["kind"] === "string")?.input["kind"] ?? concept;
  return { workflow: flow, input: { ...(typeof kind === "string" && kind ? { kind } : {}), [field]: text } };
}

/** Who wrote a check, as the page says it. */
export function speakerLabel(speaker: string | undefined): string {
  if (!speaker || speaker === "person") return "Added here";
  if (speaker === "strut") return "Seeded";
  if (speaker === "ai") return "Learned";
  return `By ${speaker}`;
}

const line = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v, null, 2));

/** A trial's message: its input's one string, else the input as it is. */
export function messageOf(input: unknown): string {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    // The run's whole input: its one string, else all of it.
    const values = Object.values(input);
    return values.length === 1 && typeof values[0] === "string" ? values[0] : JSON.stringify(input);
  }
  return line(input);
}

/** A trial's reply: its output's `text`, else the output as it is; the error when it failed. */
export function replyOf(out: { output?: unknown; error?: string }): string {
  const o = out.output;
  if (o && typeof o === "object" && typeof (o as { text?: unknown }).text === "string") return (o as { text: string }).text;
  if (o !== undefined) return line(o);
  return out.error ? `The run failed: ${out.error}` : "";
}

/** The question a trial's reply asked (the orchestrator's `ask`, shown apart from `text`); null when it asked none. */
export function askOf(out: { output?: unknown }): string | null {
  const o = out.output;
  const ask = o && typeof o === "object" ? (o as { ask?: unknown }).ask : undefined;
  const message = ask && typeof ask === "object" ? (ask as { message?: unknown }).message : undefined;
  return typeof message === "string" && message.trim() ? message : null;
}

/** The last run's samples of a check's cases whose run never opened the concept: ran, but nothing judged them. */
export function unopenedOf(check: Pick<Check, "cases">, view: Pick<ChecksView, "unopened">): number {
  return check.cases.reduce((n, c) => n + ((c.id && view.unopened?.[c.id]) || 0), 0);
}

/** Runs of a case that never opened the concept, so nothing judged them: "2 runs never opened the concept". */
export function unopenedWords(n: number): string {
  return `${n} run${n === 1 ? "" : "s"} never opened the concept`;
}

/** The job a trial's reply would have started, which was held: its title, its brief and the rest of what it named, a line each. */
export interface HeldJob {
  title?: string;
  brief: string;
  rest: string[];
}

/** The output's `held` (the orchestrator's: the job its reply would have started, src/workflows/orchestrator.yaml); null when it would have started none. The judge reads it with the reply. */
export function heldOf(out: { output?: unknown }): HeldJob | null {
  const o = out.output;
  const h = o && typeof o === "object" ? (o as { held?: unknown }).held : undefined;
  if (!h || typeof h !== "object" || Array.isArray(h)) return null;
  const { title, brief, ...rest } = h as Record<string, unknown>;
  if (typeof brief !== "string" || !brief.trim()) return null;
  const said = (v: unknown) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && !v.length);
  return {
    ...(typeof title === "string" && title.trim() ? { title } : {}),
    brief,
    rest: Object.entries(rest)
      .filter(([, v]) => said(v))
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(", ") : typeof v === "string" ? v : JSON.stringify(v)}`),
  };
}

/** "Running: 5 of 16 judged", over everything in flight; null when nothing is. */
export function runningWords(batches: readonly Pick<Batch, "total" | "done">[]): string | null {
  if (!batches.length) return null;
  const total = batches.reduce((n, b) => n + b.total, 0);
  const done = batches.reduce((n, b) => n + b.done, 0);
  return `Running: ${done} of ${total} judged`;
}

/** The samples to ask for, from what a person typed: a whole number from 1 to 20, else null. */
export function samplesOf(typed: string): number | null {
  const n = Number(typed);
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : null;
}
