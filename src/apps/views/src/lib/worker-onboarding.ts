import type { LocalText, WorkerInfo, WorkerType } from "@strut/kit";
import type { WorkerWords } from "./worker-words";

// Pure logic for first-time worker onboarding, dashboard step badges,
// qualifying/practice banners, and expected-answer formatting so unit tests
// verify it without mounting a DOM.

export interface StarterPick {
  type: WorkerType;
  /** True when starting with practice tests; false when falling back to qualifying tests. */
  practice: boolean;
  /** How many starter tasks are in the onboarding sequence. */
  total: number;
}

export interface StepBadge {
  label: string;
  tone: "accent" | "done" | "muted" | "locked";
}

/** First-time worker: active (not suspended/banned), starting level (1), and 0 completed tasks.
 *  An older server that omits `completedTasks` never triggers onboarding. */
export function isFirstTimeUser(info: Pick<WorkerInfo, "status" | "xp" | "completedTasks">): boolean {
  if (info.status === "suspended" || info.status === "banned") return false;
  return (info.xp?.level ?? 1) <= 1 && info.completedTasks === 0;
}

/** Auto-pick the starter type for a first-time user: first open unlocked type
 *  drawn by this app with ready practice tests, falling back to the first open
 *  unlocked type with qualifying tests. `prefer` (the kind the page was opened
 *  on) goes first when it is one. */
export function pickStarterType(
  info: Pick<WorkerInfo, "status" | "xp" | "completedTasks" | "types">,
  opts?: { only?: string | undefined; here?: string | undefined; prefer?: string | undefined },
): StarterPick | undefined {
  if (!isFirstTimeUser(info)) return undefined;
  const eligible = info.types
    .filter((t) => (opts?.only === undefined || t.name === opts.only) && !t.locked && (!opts?.here || t.app === opts.here))
    .sort((a, b) => Number(b.name === opts?.prefer) - Number(a.name === opts?.prefer));
  const withPractice = eligible.find((t) => (t.practice?.available ?? 0) > 0);
  if (withPractice) {
    return {
      type: withPractice,
      practice: true,
      total: Math.max(1, withPractice.practice?.need || 1),
    };
  }
  // By phase alone: `qualifying` is also true while practicing.
  const withQualify = eligible.find((t) => t.phase === "qualifying");
  if (withQualify) {
    return {
      type: withQualify,
      practice: false,
      total: Math.max(1, withQualify.qualify?.need || 1),
    };
  }
  return undefined;
}

/** Segmented progress bar counts for a first-time worker's starter run. Segment 1 is the
 *  welcome screen; the remaining segments represent the starter sequence. */
export function onboardingSegments(
  total: number,
  stage: "welcome" | "task" | "result",
  done: number,
): { segments: number; filled: number; current: number } {
  const safeTotal = Math.max(1, total);
  const segments = Math.min(10, safeTotal + 1);
  const current = Math.min(Math.max(0, done) + 1, safeTotal);
  if (stage === "welcome") {
    return { segments, filled: 1, current: 1 };
  }
  const progressCount = stage === "task" ? current : Math.min(Math.max(1, done), safeTotal);
  const filled = Math.min(segments, 1 + Math.max(1, Math.round((progressCount / safeTotal) * (segments - 1))));
  return { segments, filled, current };
}

/** Dashboard step badge for a task type, derived from `locked`, `phase`,
 *  `intro`, `practice`, and `qualify`. */
export function typeStepBadge(
  type: WorkerType,
  w: Pick<WorkerWords, "stepLearn" | "stepPractice" | "stepPracticeOpen" | "stepTest" | "stepTesting" | "stepLocked">,
  opts?: { seenIntro?: boolean; labelOfType?: (name: string, title?: LocalText) => string },
): StepBadge | undefined {
  if (type.locked) {
    const reqName = opts?.labelOfType ? opts.labelOfType(type.locked.type, type.locked.title) : type.locked.type;
    return { label: w.stepLocked(reqName), tone: "locked" };
  }
  if (!type.phase) return undefined;
  switch (type.phase) {
    case "practicing":
      if (type.intro && !opts?.seenIntro && (type.practice?.done ?? 0) === 0) {
        return { label: w.stepLearn, tone: "accent" };
      }
      if (type.practice && type.practice.need > 0) {
        return { label: w.stepPractice(type.practice.done, type.practice.need), tone: "accent" };
      }
      return { label: w.stepPracticeOpen, tone: "accent" };
    case "qualifying":
    case "waiting":
      if (type.qualify && type.qualify.need > 0) {
        return { label: w.stepTest(type.qualify.done, type.qualify.need), tone: "accent" };
      }
      return { label: w.stepTesting, tone: "accent" };
    case "qualified":
      // Earning is the normal state: no badge, so the ones that remain mean a step to take.
      return undefined;
  }
}

/** Banner line shown on the task screen while qualifying. */
export function qualifyingBannerText(
  type: WorkerType | undefined,
  w: Pick<WorkerWords, "qualifyingProgress" | "qualifyingGeneric">,
): string | undefined {
  if (!type || (type.phase !== "qualifying" && type.phase !== "waiting")) return undefined;
  const need = type.qualify?.need ?? 0;
  if (need > 0) {
    const current = Math.min((type.qualify?.done ?? 0) + 1, need);
    return w.qualifyingProgress(current, need);
  }
  return w.qualifyingGeneric;
}

/** Banner line shown on the task screen during non-onboarding practice. */
export function practiceBannerText(
  type: WorkerType | undefined,
  w: Pick<WorkerWords, "practiceProgress" | "practiceLabel">,
): string {
  if (type?.practice && type.practice.need > 0) {
    const current = Math.min(type.practice.done + 1, type.practice.need);
    return w.practiceProgress(current, type.practice.need);
  }
  return w.practiceLabel;
}

/** Format an expected practice answer as a concise human-readable string
 *  (for history rows and fallback display when no form schema is available). */
export function formatExpectedSummary(expected: unknown, w: Pick<WorkerWords, "yes" | "no">): string | undefined {
  if (expected === undefined || expected === null) return undefined;
  if (typeof expected === "string") return expected.trim() || undefined;
  if (typeof expected === "boolean") return expected ? w.yes : w.no;
  if (typeof expected === "number") return String(expected);
  if (Array.isArray(expected)) {
    const parts = expected.map((x) => formatExpectedSummary(x, w)).filter((x): x is string => Boolean(x));
    return parts.length ? parts.join(", ") : undefined;
  }
  if (typeof expected === "object") {
    const entries = Object.entries(expected as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null && v !== "");
    if (entries.length === 0) return undefined;
    if (entries.length === 1) return formatExpectedSummary(entries[0]![1], w);
    const parts = entries
      .map(([k, v]) => {
        const formatted = formatExpectedSummary(v, w);
        return formatted ? `${k}: ${formatted}` : undefined;
      })
      .filter((x): x is string => Boolean(x));
    return parts.length ? parts.join(" · ") : undefined;
  }
  return String(expected);
}

/** The home's two lists (Tasks' WorkHome): `ready`, every type with
 *  something of it to do now — a task waiting, a practice or check to take,
 *  standing work, the one in hand, another app's kind (its own queue) or a
 *  locked one (its badge says what opens it); and `later`, the types they
 *  hold with nothing to do now. A starter run done, with none of its work
 *  waiting, is in neither: it has done its job. */
export function homeLists(types: readonly WorkerType[], o: { here?: string; holding?: string } = {}): { ready: WorkerType[]; later: WorkerType[] } {
  const idle = (t: WorkerType) =>
    !(o.here && t.app !== o.here) &&
    !t.locked &&
    !t.standing &&
    (t.waiting ?? 0) === 0 &&
    t.phase !== "practicing" &&
    t.phase !== "qualifying" &&
    o.holding !== t.name;
  const listed = types.filter((t) => !(t.starter && idle(t)));
  return { ready: listed.filter((t) => !idle(t)), later: listed.filter(idle) };
}
