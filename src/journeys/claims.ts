/**
 * A journey as a CLAIM about its app (plans/journey-claims.md): the check
 * answer one play gives (`app/journey`, run as the claim's check), and the
 * rows "run the tests" and the app's claims card read. Pure; the claims
 * themselves are recorded by `reconcileAppClaims` (src/claims-authoring.ts)
 * and checked by `verifyApp` (src/verify.ts). A node a package keeps — a
 * workspace — has the same rows (plans/workspace-journey-claims.md): its
 * journeys are recorded by `reconcileNodeClaims` and each web play by
 * `recordNodePlay`, versioned by `nodeVersion`.
 */
import { createHash } from "node:crypto";
import type { CheckNotEvaluated, CheckResult } from "../graph/claims.js";
import type { LastVerify } from "../verify.js";
import type { LedgerClaim } from "../ledger.js";
import { callsLine } from "./calls.js";
import type { JourneyResult } from "./result.js";

/** What a journey's check reads: the app, the version under check (its
 *  label and tree hash) and the mode it is played in. */
export interface AppCheckSubject {
  app: string;
  version: string;
  hash: string;
  mode: "free" | "full";
}

/** The version a web play of a node was of: a hash of the commit each
 *  repository was at, in any order (none given: one version for every play,
 *  so each claim's newest play decides). */
export function nodeVersion(commits: Readonly<Record<string, string>> | undefined): string {
  const lines = Object.entries(commits ?? {})
    .map(([repo, sha]) => `${repo} ${sha}`)
    .sort();
  return createHash("sha256").update(lines.join("\n"), "utf8").digest("hex").slice(0, 16);
}

/** A served walkthrough's path under its job's or run's files:
 *  `/jobs/<job>/files/<rel>` or `/artifacts/<runId>/<rel>` → `<rel>`. */
function relOf(url: string): string | undefined {
  const m = /^\/(?:jobs\/[^/]+\/files|artifacts\/[^/]+)\/(.+)$/.exec(url.split(/[?#]/, 1)[0]!);
  return m?.[1];
}

/**
 * One play as the check contract (src/verify.ts `mapCheckResult`). It
 * supports the claim when every step held, and refutes it with the step
 * where it stopped. It says NOTHING — `notEvaluated`, so no evidence is
 * written ("not evaluated, never fail") — when the journey never reached the
 * app: step 0 (the throwaway strut or browser would not start, the live-data
 * guard refused it, a value or shell was missing), or free mode had no
 * recording for a model call it failed on. Asserted when a `judge` step
 * asked a model. `cost` is what the play spent: the verify pass counts it.
 */
export function journeyCheckResult(r: JourneyResult): (CheckResult | CheckNotEvaluated) & { cost: number } {
  const cost = r.cost;
  const f = r.failed;
  if (f && f.step === 0) return { notEvaluated: `not played (${f.verb}): ${f.seen}`, cost };
  if (!r.pass && r.needsFullRun?.length) {
    return { notEvaluated: `free mode has no recorded answer for ${r.needsFullRun.join(", ")}: play it once in full mode`, cost };
  }
  const notes = [
    ...(r.notJudged.length ? [`${r.notJudged.length} judge step${r.notJudged.length === 1 ? "" : "s"} not judged (free mode).`] : []),
    ...(r.flaky ? ["It failed the first time and passed played again."] : []),
    ...(r.calls ? [`The page made ${callsLine(r.calls)}.`] : []),
  ];
  const content = r.pass
    ? ["Every step held.", ...notes].join(" ")
    : [`Stopped at step ${f!.step} (${f!.verb}): expected ${f!.expected}; saw ${f!.seen.replace(/[.\s]+$/, "")}.`, ...notes].join(" ");
  const rel = r.walkthrough ? relOf(r.walkthrough) : undefined;
  return {
    supports: r.pass,
    content,
    ...(r.walkthrough ? { locator: { url: r.walkthrough, ...(rel ? { path: rel } : {}) } } : {}),
    ...(r.judged ? { asserted: true } : {}),
    cost,
  };
}

/** One journey's claim as "run the tests" and the claims card read it. */
export interface JourneyClaimRow {
  /** The file's name: `journeys/<journey>.yaml`. */
  journey: string;
  claim: string;
  /** The claim's id (absent where claims are off: nothing is recorded). */
  id?: string;
  /** On the live version: supported, refuted; `stale` when its newest play
   *  was of an older version; `unknown` before its first. */
  status: LedgerClaim["status"];
  /** The newest play's verdict: every step held, or where it stopped. */
  verdict?: string;
  /** That play's walkthrough, a frame per step (a served path): in the
   *  job's files when it was played under a job, else in the kept check
   *  run's artifacts. */
  walkthrough?: string;
  /** When that play was (ISO). */
  at?: string;
  /** That verdict rests on a model's judgment (a `judge` step). */
  asserted?: true;
  /** Played by THIS call; `notPlayed` says why one was not. */
  played?: true;
  notPlayed?: string;
}

/** The rows of an app's claims: one per journey, from its ledger (each
 *  claim's one check is named by its journey) and, after a pass, what the
 *  pass did with each check. */
export function journeyRows(claims: readonly LedgerClaim[]): JourneyClaimRow[] {
  return claims
    .map((c): JourneyClaimRow => {
      const check = c.checks[0];
      const last: LastVerify | undefined = check?.lastVerify;
      const at = c.latest?.observed_at;
      const url = c.latest?.locator?.url;
      return {
        journey: check?.name ?? "",
        claim: c.text,
        id: c.id,
        status: c.status,
        ...(c.latest?.content ? { verdict: c.latest.content } : {}),
        ...(url ? { walkthrough: url } : {}),
        ...(typeof at === "number" ? { at: new Date(at * 1000).toISOString() } : {}),
        ...(c.assertedOnly ? { asserted: true as const } : {}),
        ...(last && "ran" in last ? { played: true as const } : {}),
        ...(last && "skipped" in last ? { notPlayed: last.reason ?? last.skipped } : {}),
      };
    })
    .sort((a, b) => a.journey.localeCompare(b.journey));
}

/** The rows of a play where nothing is recorded (claims off): each result
 *  read as its check would be, its status from this play alone. */
export function playedRows(results: readonly JourneyResult[], at = new Date().toISOString()): JourneyClaimRow[] {
  return results.map((r) => {
    const check = journeyCheckResult(r);
    if ("notEvaluated" in check) return { journey: r.journey, claim: r.claim, status: "unknown", notPlayed: check.notEvaluated };
    return {
      journey: r.journey,
      claim: r.claim,
      status: check.supports ? "supported" : "refuted",
      verdict: check.content,
      ...(r.walkthrough ? { walkthrough: r.walkthrough } : {}),
      at,
      ...(check.asserted ? { asserted: true as const } : {}),
      played: true,
    };
  });
}
