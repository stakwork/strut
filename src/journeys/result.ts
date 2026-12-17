/**
 * A journey's RESULT, the same for every target (plans/app-journeys.md "How
 * failures reach the person"): pass or fail, the step that failed with what
 * was expected and seen, the two choices a failure offers, and its
 * walkthrough — a frame per step. The app runner (./runner.ts) and the web
 * runner (./web.ts) both play a journey through `playInto`.
 */
import type { Recording } from "../browser/walkthrough.js";
import type { CallsSummary } from "./calls.js";
import type { Journey, JourneyTarget } from "./journey.js";
import { playJourney, type JourneyFailure, type PlayDeps } from "./play.js";

/** The two choices every failure offers (plans/app-journeys.md "Choices on a failure"). */
export const FAILURE_CHOICES = ["fix-app", "update-test"] as const;

export interface JourneyResult {
  journey: string;
  claim: string;
  layer: "app" | "e2e";
  pass: boolean;
  /** Failed, then passed when played again from the start in fresh
   *  sessions (web journeys): `failed` is the first try's, and so is the
   *  walkthrough. Counted on its own, never as passed. */
  flaky?: true;
  failed?: JourneyFailure;
  /** On a failure: what the person may do about it. */
  choices?: typeof FAILURE_CHOICES;
  notJudged: number[];
  /** `judge` steps a model was asked about (full mode). */
  judged?: number;
  /** Model calls free mode had no recording for: the journey needs one full
   *  run, which says nothing about the app. */
  needsFullRun?: string[];
  /** The walkthrough's manifest: a frame per step. */
  walkthrough?: string;
  /** The `step_run` calls the page made (./calls.ts), `calls.json` beside
   *  the walkthrough: an app journey's, when it made any. */
  calls?: CallsSummary;
  /** Dollars: the journey's own `judge` calls, and the apps' model calls in full mode. */
  cost: number;
}

/** One run's journeys, played: an app's, or a web app's (`app` is then what
 *  the caller called it, `commits` the code each repository was at). */
export interface JourneysRun {
  app: string;
  target?: JourneyTarget;
  commits?: Record<string, string>;
  results: JourneyResult[];
}

/** A result before it is played. */
export function resultOf(j: Journey): JourneyResult {
  return { journey: j.name, claim: j.claim, layer: j.layer, pass: false, notJudged: [], cost: 0 };
}

/** A journey that could not be played at all — step 0, before its first
 *  step: a result too, never a throw. */
export function notPlayed(j: Journey, verb: string, expected: string, seen: string, walkthrough?: string): JourneyResult {
  return { ...resultOf(j), failed: { step: 0, verb, expected, seen }, choices: FAILURE_CHOICES, ...(walkthrough ? { walkthrough } : {}) };
}

/** Play `j` into `recording` — a frame after every step — and finish it.
 *  Throws only when the instrument breaks (no browser); the recording is
 *  then the caller's to finish. */
export async function playInto<P>(recording: Recording, j: Journey, deps: Omit<PlayDeps<P>, "frame">): Promise<JourneyResult> {
  const { driver } = deps;
  const played = await playJourney(j, {
    ...deps,
    frame: async (caption, step, failed) => {
      const looked = await driver.look();
      await recording.addFrame(looked.png, { caption, pageUrl: looked.url, ...(step ? { step: { [step.verb]: step.arg } } : {}), ...(failed ? { failed } : {}) });
    },
  });
  const f = played.failed;
  await recording.finish(f ? [`step ${f.step} (${f.verb}): expected ${f.expected}; saw ${f.seen}`] : []);
  return {
    ...resultOf(j),
    pass: played.pass,
    ...(f ? { failed: f, choices: FAILURE_CHOICES } : {}),
    notJudged: played.notJudged,
    ...(played.judged ? { judged: played.judged } : {}),
    walkthrough: recording.url,
    cost: played.cost,
  };
}
