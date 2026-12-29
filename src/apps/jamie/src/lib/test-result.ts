// A test of a change to a page (knowledge/test-result with `detail`), as
// its card reads it: how often each check held without the change and with
// it, and whether that difference is more than chance. The numbers are what
// was judged, read live, never a model's retelling of them. Pure; tested by
// src/apps/jamie.test.ts.

/** One side of a check: how many judged runs held, of how many, and each run. */
export interface SideResult {
  held: number;
  of: number;
  costUsd: number;
  runs?: Array<{ run: string; held: boolean; reason?: string; costUsd?: number }>;
}

export interface CheckResult {
  claim: string;
  text: string;
  before: SideResult;
  after: SideResult;
}

export interface TestResult {
  settled: boolean;
  test?: string;
  concept?: string;
  /** The wording tried is the page now (changes already made, or a test used). */
  inUse?: boolean;
  running?: { done: number; total: number };
  checks?: CheckResult[];
  wording?: { before?: string; after?: string };
  errors?: string[];
  problem?: string;
  error?: string;
}

/** What a check's two sides say. */
export type Shift = "better" | "worse" | "unclear" | "unjudged";

/** Below this, a difference is called: chance alone would make one this
 *  large less than one time in twenty. */
export const CLEAR_P = 0.05;

/** ln(k!) for k = 0..n. */
function logFactorials(n: number): number[] {
  const out = [0];
  for (let k = 1; k <= n; k++) out.push(out[k - 1]! + Math.log(k));
  return out;
}

/**
 * Two-sided Fisher exact test: how likely a split at least this uneven is,
 * were both sides alike — `heldA` of `ofA` against `heldB` of `ofB`. Exact,
 * so it is honest at the handful of runs a test has. 1 when a side has none.
 */
export function fisherP(heldA: number, ofA: number, heldB: number, ofB: number): number {
  if (ofA <= 0 || ofB <= 0) return 1;
  const n = ofA + ofB;
  const held = heldA + heldB;
  const lf = logFactorials(n);
  const choose = (m: number, k: number) => lf[m]! - lf[k]! - lf[m - k]!;
  const p = (x: number) => Math.exp(choose(ofA, x) + choose(ofB, held - x) - choose(n, held));
  const at = p(heldA);
  let sum = 0;
  for (let x = Math.max(0, held - ofB); x <= Math.min(ofA, held); x++) {
    const px = p(x);
    if (px <= at * (1 + 1e-7)) sum += px;
  }
  return Math.min(1, sum);
}

/** Better or worse only when the difference is clear (`CLEAR_P`); a side
 *  with no judged run is not judged yet. */
export function shiftOf(c: Pick<CheckResult, "before" | "after">): Shift {
  if (!c.before.of || !c.after.of) return "unjudged";
  if (fisherP(c.before.held, c.before.of, c.after.held, c.after.of) >= CLEAR_P) return "unclear";
  return c.after.held / c.after.of > c.before.held / c.before.of ? "better" : "worse";
}

/** What the person reads for each. */
export const SHIFT_WORDS: Record<Shift, string> = {
  better: "Better",
  worse: "Worse",
  unclear: "No clear difference",
  unjudged: "Not judged yet",
};

/** Every judged run and what they cost, both sides, every check: a run
 *  judged by two checks is one run, so runs are counted by id. */
export function testTotals(r: Pick<TestResult, "checks">): { runs: number; costUsd: number } {
  const seen = new Map<string, number>();
  for (const c of r.checks ?? []) for (const side of [c.before, c.after]) for (const run of side.runs ?? []) seen.set(run.run, run.costUsd ?? 0);
  const costUsd = [...seen.values()].reduce((n, c) => n + c, 0);
  return { runs: seen.size, costUsd: Math.round(costUsd * 100) / 100 };
}

/** The card's headline: how many checks moved each way, in words, and
 *  every verdict on either side pooled — how often the rules held, without
 *  the change and with it. */
export interface Headline {
  better: number;
  worse: number;
  words: string;
  /** What the words are: a gain, a loss (any check worse), or neither. */
  tone: "better" | "worse" | "neutral";
  before: { held: number; of: number };
  after: { held: number; of: number };
}

const rules = (n: number) => `${n} ${n === 1 ? "rule" : "rules"}`;

export function headlineOf(checks: ReadonlyArray<Pick<CheckResult, "before" | "after">>): Headline {
  const shifts = checks.map(shiftOf);
  const better = shifts.filter((s) => s === "better").length;
  const worse = shifts.filter((s) => s === "worse").length;
  const pool = (side: "before" | "after") => checks.reduce((n, c) => ({ held: n.held + c[side].held, of: n.of + c[side].of }), { held: 0, of: 0 });
  const words =
    !checks.length || shifts.every((s) => s === "unjudged")
      ? "Not judged yet"
      : worse && better
        ? `Better on ${rules(better)}, worse on ${worse}`
        : worse
          ? `Worse on ${rules(worse)}`
          : better
            ? `Better on ${better} of ${rules(checks.length)}${better < checks.length ? ", none worse" : ""}`
            : "No clear difference";
  return { better, worse, words, tone: worse ? "worse" : better ? "better" : "neutral", before: pool("before"), after: pool("after") };
}

/** "78%", or "–" for no judged run. */
export const shareText = (s: { held: number; of: number }): string => (s.of ? `${Math.round((s.held / s.of) * 100)}%` : "–");
