/**
 * Pure statistical helpers for Claim counts and branch comparison
 * (`plans/claim-trials.md` §2; Contract §3):
 *   - One-sided 95% Clopper–Pearson lower bound on a Claim's pass rate;
 *   - Two-sided Fisher exact test comparing branch vs main on `(passed, judged)`;
 *   - Outcome decision (`better` / `worse` only when `p < 0.05`).
 *
 * Zero external dependencies.
 */

export interface ClaimCount {
  passed: number;
  judged: number;
  /** One-sided 95% Clopper–Pearson lower bound on pass rate; null when judged === 0. */
  low: number | null;
}

export type CompareOutcome = "better" | "worse" | "same" | "unmeasured";

const LANCZOS_G = 7;
const LANCZOS_C = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
];

function lgamma(z: number): number {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z);
  const x = z - 1;
  let a = LANCZOS_C[0]!;
  for (let i = 1; i < LANCZOS_C.length; i++) a += LANCZOS_C[i]! / (x + i);
  const t = x + LANCZOS_G + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

function betacf(a: number, b: number, x: number): number {
  const MAX_ITER = 200;
  const EPS = 3e-14;
  const FPMIN = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAX_ITER; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

/** Regularized incomplete beta function $I_x(a, b)$ for $0 \le x \le 1$, $a > 0$, $b > 0$. */
function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (bt * betacf(a, b, x)) / a;
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/**
 * One-sided `(1 - alpha)` Clopper–Pearson lower confidence bound on a binomial
 * pass rate `passed / judged` (default `alpha = 0.05`, i.e., 95% confidence).
 * Returns `null` when `judged <= 0`, `0` when `passed <= 0`, and `alpha^(1/n)`
 * when `passed === judged`.
 */
export function clopperPearsonLow(passed: number, judged: number, alpha = 0.05): number | null {
  if (!Number.isFinite(judged) || judged <= 0) return null;
  const n = Math.trunc(judged);
  const k = Math.max(0, Math.min(Math.trunc(passed), n));
  if (k <= 0) return 0;
  if (k >= n) return Math.pow(alpha, 1 / n);
  let lo = 0;
  let hi = 1;
  const b = n - k + 1;
  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2;
    if (regularizedIncompleteBeta(mid, k, b) < alpha) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function claimCountOf(passed: number, judged: number, alpha = 0.05): ClaimCount {
  const n = Math.max(0, Math.trunc(judged));
  const k = Math.max(0, Math.min(Math.trunc(passed), n));
  return { passed: k, judged: n, low: clopperPearsonLow(k, n, alpha) };
}

function binomBig(n: number, k: number): bigint {
  if (k < 0 || k > n) return 0n;
  const m = Math.min(k, n - k);
  let res = 1n;
  for (let i = 1; i <= m; i++) res = (res * BigInt(n - m + i)) / BigInt(i);
  return res;
}

function logChoose(n: number, k: number): number {
  if (k < 0 || k > n) return -Infinity;
  return lgamma(n + 1) - lgamma(k + 1) - lgamma(n - k + 1);
}

/**
 * Two-sided Fisher exact test of branch (`branchPassed / branchJudged`)
 * against main (`mainPassed / mainJudged`): the probability, with the
 * margins fixed, of a table no more likely than the one observed — so a
 * difference counts the same whichever way it goes, never the direction
 * picked after seeing it. `1` when the shares are equal; `null` when either
 * side judged nothing. Exact (`BigInt`) up to 250 verdicts, so a boundary
 * value is bit-exact; past that, in logs with R's relative tolerance.
 */
export function fisherExactTwoSided(mainPassed: number, mainJudged: number, branchPassed: number, branchJudged: number): number | null {
  const n1 = Math.trunc(mainJudged);
  const n2 = Math.trunc(branchJudged);
  if (n1 <= 0 || n2 <= 0) return null;
  const a = Math.max(0, Math.min(Math.trunc(mainPassed), n1));
  const c = Math.max(0, Math.min(Math.trunc(branchPassed), n2));
  if (c * n1 === a * n2) return 1;
  const K = a + c;
  const N = n1 + n2;
  const lo = Math.max(0, K - n1);
  const hi = Math.min(n2, K);
  if (N <= 250) {
    // Every table's probability over the same denominator: compare numerators.
    const num = (x: number) => binomBig(n2, x) * binomBig(n1, K - x);
    const observed = num(c);
    let sum = 0n;
    for (let x = lo; x <= hi; x++) {
      const n = num(x);
      if (n <= observed) sum += n;
    }
    const den = binomBig(N, K);
    return Math.min(1, Number((sum * 1_000_000_000_000_000n) / den) / 1e15);
  }
  const logP = (x: number) => logChoose(n2, x) + logChoose(n1, K - x) - logChoose(N, K);
  const observed = logP(c);
  let p = 0;
  for (let x = lo; x <= hi; x++) {
    const l = logP(x);
    if (l <= observed + 1e-7) p += Math.exp(l);
  }
  return Math.min(1, Math.max(0, p));
}

export const COMPARE_ALPHA = 0.05;

/**
 * Compare a branch side against main on one Claim with the two-sided Fisher
 * exact test at `alpha` (0.05): `better` or `worse` (by the direction of the
 * shares) only when `p < alpha`, `same` otherwise.
 */
export function compareClaimStats(
  main: { passed: number; judged: number },
  branch: { passed: number; judged: number },
  alpha = COMPARE_ALPHA,
): { outcome: CompareOutcome; p: number | null; shareDelta: number | null } {
  if (main.judged <= 0 || branch.judged <= 0) return { outcome: "unmeasured", p: null, shareDelta: null };
  const mainShare = main.passed / main.judged;
  const branchShare = branch.passed / branch.judged;
  const shareDelta = branchShare - mainShare;
  const p = fisherExactTwoSided(main.passed, main.judged, branch.passed, branch.judged);
  let outcome: CompareOutcome = "same";
  if (p !== null && p < alpha) {
    if (branchShare > mainShare) outcome = "better";
    else if (branchShare < mainShare) outcome = "worse";
  }
  return { outcome, p, shareDelta };
}
