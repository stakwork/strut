// The kept TRIALS as the Experiments view draws them — pure, no React
// (src/trials.ts `TrialView`, `TrialSummary`; `knowledge/trials`).
import type { Sample } from "./checks";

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
  status: "running" | "done" | "stopped";
  /** Who stopped it: set from the stop on, before its last runs have ended. */
  stopped?: string;
  package?: string;
  claim?: string;
  n: number;
  budget?: { usd: number; spentUsd: number; leftUsd: number; job: string };
  arms: TrialArm[];
  /** `request` is absent for a hidden task's reader who may not read it. */
  cases: Array<{ id: string; request?: string; arms: Array<{ passed: number; judged: number; lost: number }> }>;
  /** The samples that failed: the error the run ended on, and what each check that failed it said. */
  failed: Array<{ arm: string; case: string; workflow: string; run: string; error?: string; said: Array<{ claim: string; content: string }> }>;
  /** The samples with no verdict: lost, not run, or done with a check that could not run or none that judged it. */
  left: Array<{ arm: string; case: string; state: "lost" | "unrun" | "done"; workflow?: string; run?: string; why?: string }>;
}

export interface TrialSummary {
  id: string;
  at: string;
  status: "running" | "done" | "stopped";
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

/** A case as a row names it. */
export const caseName = (c: { request?: string } | undefined): string => c?.request ?? "Hidden task";

/** A sample as a row draws it: `words`, why it failed or has no verdict; `sample`, what a click opens (`SamplePanel`), absent when nothing ran. */
export interface SampleRow {
  key: string;
  arm: string;
  case: string;
  words: string;
  sample?: Sample;
}

const rowOf = (x: { arm: string; case: string; workflow?: string; run?: string }, i: number, lines: string[]): SampleRow => ({
  key: x.run ?? String(i),
  arm: x.arm,
  case: x.case,
  words: lines.join(" · "),
  ...(x.run && x.workflow ? { sample: { run: x.run, workflow: x.workflow, supports: false, content: lines.join("\n"), trial: true } } : {}),
});

export const failedRows = (v: TrialView): SampleRow[] => v.failed.map((f, i) => rowOf(f, i, [...(f.error ? [f.error] : []), ...f.said.map((s) => s.content)]));

/** The samples with no verdict, but for those a stop left unrun: the trial says it was stopped. */
export const leftRows = (v: TrialView): SampleRow[] => v.left.filter((l) => !(l.state === "unrun" && l.why === v.stopped)).map((l, i) => rowOf(l, i, l.why ? [l.why] : []));

/** Dollars, to the cent below $10 and whole above. */
export const money = (usd: number): string => (usd >= 10 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`);

/** An arm's samples that passed, of those judged, as a share. */
export const armLine = (a: Pick<TrialArm, "passed" | "judged">): string => (a.judged ? `${a.passed}/${a.judged} (${Math.round((100 * a.passed) / a.judged)}%)` : "none judged");

/** An arm against the first, in a word and its p. */
export const compareWord = (c: TrialCompare): string =>
  c.outcome === "unmeasured" ? "not measured" : `${c.outcome}${c.p === null ? "" : `, p ${c.p < 0.001 ? "< 0.001" : c.p.toFixed(3)}`}`;
