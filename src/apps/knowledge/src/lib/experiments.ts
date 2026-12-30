// The kept TRIALS as the Experiments view draws them — pure, no React
// (src/trials.ts `TrialView`, `TrialSummary`; `knowledge/trials`).

export interface TrialCompare {
  outcome: "better" | "worse" | "same" | "unmeasured";
  p: number | null;
  shareDelta: number | null;
}

export interface TrialArm {
  branch: string;
  samples: number;
  passed: number;
  judged: number;
  done: number;
  lost: number;
  unrun: number;
  left: number;
  ms: number;
  cost: number;
  compare?: TrialCompare;
}

export interface TrialView {
  id: string;
  at: string;
  status: "running" | "done";
  package?: string;
  claim?: string;
  n: number;
  budget?: { usd: number; spentUsd: number; leftUsd: number; job: string };
  arms: TrialArm[];
  cases: Array<{ id: string; request: string; arms: Array<{ passed: number; judged: number; lost: number }> }>;
}

export interface TrialSummary {
  id: string;
  at: string;
  status: "running" | "done";
  package?: string;
  claim?: string;
  arms: string[];
  samples: number;
  done: number;
  lost: number;
  left: number;
  cost: number;
  budget?: { usd: number; spentUsd: number };
}

export interface TrialList {
  trials: TrialSummary[];
  sets: Array<{ package: string; claims: number; cases: number }>;
  branches?: string[];
}

/** Dollars, to the cent below $10 and whole above. */
export const money = (usd: number): string => (usd >= 10 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`);

/** An arm's samples that passed every check, of those judged, as a share. */
export const armLine = (a: Pick<TrialArm, "passed" | "judged">): string => (a.judged ? `${a.passed}/${a.judged} (${Math.round((100 * a.passed) / a.judged)}%)` : "none judged");

/** An arm against the first, in a word and its p. */
export const compareWord = (c: TrialCompare): string =>
  c.outcome === "unmeasured" ? "not measured" : `${c.outcome}${c.p === null ? "" : `, p ${c.p < 0.001 ? "< 0.001" : c.p.toFixed(3)}`}`;
