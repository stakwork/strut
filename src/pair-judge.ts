/**
 * The PAIR JUDGE (plans/job-evals.md item 4): a test made from past jobs is
 * read by comparing deliverables, two at a time, never by a rubric.
 *
 * - **What is judged.** Each replay's deliverable (src/replay.ts): the last
 *   job's files, its held pushes and pull requests, the last reply, and the
 *   stand-in's notes, plus a screenshot of any app it delivered, taken when
 *   the replay ended and before it is cleared. A contaminated replay is
 *   recorded and never paired.
 * - **Pairs.** A case's first replay on today's pages is paired with its
 *   first on the changed pages, its second with the second, and so on,
 *   across the batches a test runs (a base side topped up later still pairs
 *   in order). When both sides of a pair are in, the judge runs.
 * - **The judge** gets the original request and both deliverables, X and Y
 *   in a random order, and answers `{ better, reason }`. It is then asked
 *   again with the order swapped. Two answers that disagree count as
 *   `same`, which cancels a judge's habit of preferring one place.
 * - **The result**, per case and overall: the change's wins, losses and
 *   ties; a two-sided sign test over the pairs that aren't ties; and each
 *   side's median cost and time.
 *
 * On disk, one file per test (`trials/pairs/<test>.json`): every replay
 * recorded and every verdict. Written by one queue per test, so two replays
 * that end together never lose each other.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HeldRecord, ReplayDeliverable } from "./replay.js";
import type { RunStore } from "./store.js";
import type { RunRef } from "./work.js";

/** The judge's workflow (src/workflows/system/judge-pair). */
export const PAIR_JUDGE_WORKFLOW = "judge-pair";

export type Side = "base" | "change";

/** One replay as the pairs record it. */
export interface PairReplay {
  case: string;
  side: Side;
  /** Its place among its case's replays on its side: 0 for the first. */
  k: number;
  /** The replay's root run. */
  run: string;
  /** Its id (`SampleScope.sample`): what is cleared once its pair is judged. */
  sample?: string;
  /** Its job's directory and its screenshots', for the judge's reads. */
  dirs: { job?: string; shots?: string };
  deliverable: ReplayDeliverable;
  /** Screenshots of the apps it delivered, by app name: paths inside `dirs.shots`. */
  shots?: Record<string, string>;
  costUsd: number;
  ms: number;
  /** It named the original job: never paired. */
  contaminated?: boolean;
  at: string;
}

/** One judged pair (plans/job-evals.md Contracts). */
export interface PairVerdict {
  test: string;
  case: string;
  pair: number;
  base: string;
  change: string;
  better: Side | "same";
  /** The two orders' reasons: the first asked, then the swapped one. */
  reasons: [string, string];
  /** Which side was X the first time. */
  first: Side;
  contaminated?: Side | "both";
  cost: { base: number; change: number };
  ms: { base: number; change: number };
  at: string;
}

/** What one ask of the judge answers. */
export interface JudgeAnswer {
  better: "X" | "Y" | "same";
  reason: string;
}

/** What the judge is asked: the request, and the two deliverables as X and Y. */
export interface JudgeAsk {
  request: string;
  x: PairReplay;
  y: PairReplay;
}

/** The change's tally: wins, losses, ties, the sign test, and each side's medians. */
export interface PairTally {
  wins: number;
  losses: number;
  same: number;
  /** Pairs with a contaminated side: no verdict. */
  contaminated: number;
  /** Two-sided sign test over wins and losses; absent when there are none. */
  p?: number;
  median: { costUsd: { base?: number; change?: number }; ms: { base?: number; change?: number } };
}

/** A test's pairs as the Knowledge app reads them: a row per case, and the whole. */
export interface PairsView {
  cases: Array<{
    case: string;
    request?: string;
    tally: PairTally;
    pairs: Array<PairVerdict & { deliverables: { base: ReplayDeliverable; change: ReplayDeliverable }; shots?: { base?: Record<string, string>; change?: Record<string, string> } }>;
  }>;
  overall: PairTally;
  /** Replays still waiting for the other side. */
  waiting: number;
}

interface PairsFile {
  test: string;
  /** Each case's request, as the judge was shown it. */
  requests: Record<string, string>;
  replays: PairReplay[];
  verdicts: PairVerdict[];
}

// ── Pure: the sign test, medians, the tally ────────────────────────────────

/** The two-sided exact sign test: the chance of a split at least this
 *  lopsided between `wins` and `losses` were each pair a coin toss. */
export function signTest(wins: number, losses: number): number | undefined {
  const n = wins + losses;
  if (!n) return undefined;
  const k = Math.min(wins, losses);
  // P(X <= k) for X ~ Binomial(n, 1/2), in logs so a large n stays finite.
  let logC = 0;
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    if (i > 0) logC += Math.log(n - i + 1) - Math.log(i);
    tail += Math.exp(logC - n * Math.LN2);
  }
  return Math.min(1, 2 * tail);
}

export function median(xs: readonly number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Two answers, the second asked with the order swapped, as one verdict. */
export function combine(first: Side, a: JudgeAnswer, b: JudgeAnswer): Side | "same" {
  const other: Side = first === "base" ? "change" : "base";
  // The first time X was `first`; the second time X was the other side.
  const pick = (ans: JudgeAnswer, x: Side, y: Side): Side | "same" => (ans.better === "X" ? x : ans.better === "Y" ? y : "same");
  const one = pick(a, first, other);
  const two = pick(b, other, first);
  return one === two ? one : "same";
}

/** The tally of some verdicts, with the medians of the replays they paired. */
export function tally(verdicts: readonly PairVerdict[], replays: readonly PairReplay[]): PairTally {
  const judged = verdicts.filter((v) => !v.contaminated);
  const wins = judged.filter((v) => v.better === "change").length;
  const losses = judged.filter((v) => v.better === "base").length;
  const same = judged.filter((v) => v.better === "same").length;
  const p = signTest(wins, losses);
  const clean = replays.filter((r) => !r.contaminated);
  const of = (side: Side, k: "costUsd" | "ms") => median(clean.filter((r) => r.side === side).map((r) => r[k]));
  const m = (k: "costUsd" | "ms") => {
    const base = of("base", k);
    const change = of("change", k);
    return { ...(base !== undefined ? { base } : {}), ...(change !== undefined ? { change } : {}) };
  };
  return { wins, losses, same, contaminated: verdicts.length - judged.length, ...(p !== undefined ? { p } : {}), median: { costUsd: m("costUsd"), ms: m("ms") } };
}

// ── What the judge reads ───────────────────────────────────────────────────

/** A request's words: the message a case replays. */
export function requestText(input: unknown): string {
  if (typeof input === "string") return input;
  const o = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  for (const k of ["message", "prompt", "text", "request"]) if (typeof o[k] === "string" && o[k]) return o[k] as string;
  return JSON.stringify(input ?? null);
}

const heldLine = (h: HeldRecord) =>
  h.kind === "publish"
    ? `- a new version of the existing ${h.what ?? "thing"} "${h.name ?? "?"}" (held, never published)${h.file ? `: ${h.file.split("/held/")[1] ? `held/${h.file.split("/held/")[1]}` : ""}` : ""}`
    : h.kind === "pull-request"
    ? `- a pull request (held, never sent)${h.title ? `: "${h.title}"` : ""}${h.head ? ` from ${h.head}` : ""}${h.base ? ` into ${h.base}` : ""}${h.body ? `\n  ${h.body.slice(0, 2000).replace(/\n/g, "\n  ")}` : ""}`
    : `- a push (held, never sent)${h.branch ? ` to ${h.branch}` : ""}${h.message ? `: ${h.message}` : ""}`;

/** One deliverable as the judge's prompt shows it; its files are read through `context/work-file`, under `label`. */
export function renderDeliverable(label: "X" | "Y", r: PairReplay): string {
  const d = r.deliverable;
  const parts = [`══ DELIVERABLE ${label} ══`];
  parts.push(`THE REPLY TO THE PERSON:\n${d.text?.trim() || "(none)"}`);
  if (d.artifacts.length) {
    parts.push(
      `WHAT IT DELIVERED:\n${d.artifacts
        .map((a) => `- ${a.title ?? "(untitled)"}${a.kind ? ` [${a.kind}]` : ""}${a.app ? ` the app "${a.app}"` : ""}${a.path ? ` — file ${label}.job/${a.path}` : ""}${a.url ? ` — ${a.url}` : ""}`)
        .join("\n")}`,
    );
  } else parts.push("WHAT IT DELIVERED: nothing declared");
  if (r.shots && Object.keys(r.shots).length) parts.push(`SCREENSHOTS OF ITS APPS:\n${Object.entries(r.shots).map(([app, p]) => `- "${app}": ${label}.shots/${p}`).join("\n")}`);
  if (d.held.length) parts.push(`PUSHES, PULL REQUESTS AND PUBLISHES:\n${d.held.map(heldLine).join("\n")}`);
  if (d.notes.length) {
    parts.push(
      `QUESTIONS IT ASKED AND PROPOSALS IT MADE (answered by a stand-in for the person):\n${d.notes
        .map((n) => (n.kind === "asked" ? `- asked: ${n.question}\n  answered: ${n.answer}` : `- proposed: ${n.title} (${n.step})\n  answered: ${n.answer}`))
        .join("\n")}`,
    );
  }
  const folders = [r.dirs.job ? `${label}.job/` : "", r.dirs.shots ? `${label}.shots/` : ""].filter(Boolean);
  parts.push(`ITS FOLDERS: ${folders.length ? folders.join(", ") : "none"}`);
  return parts.join("\n\n");
}

/** The folders of a pair's files, by label (`X.job`, `Y.shots`), as `context/work-file` reads them. */
export function pairFolders(x: PairReplay, y: PairReplay): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [label, r] of [["X", x], ["Y", y]] as const) {
    if (r.dirs.job) out[`${label}.job`] = r.dirs.job;
    if (r.dirs.shots) out[`${label}.shots`] = r.dirs.shots;
  }
  return out;
}

/** What a replay spent and how long it took: its top-level runs' cost, and from its first start to its last end. */
export async function spentOf(store: Pick<RunStore, "getRunSummary">, runs: readonly RunRef[]): Promise<{ costUsd: number; ms: number }> {
  let costUsd = 0;
  let from = Infinity;
  let to = -Infinity;
  for (const r of runs) {
    const s = await store.getRunSummary(r.workflow, r.runId).catch(() => null);
    if (!s) continue;
    if (!s.parentRunId) costUsd += s.totals?.cost ?? 0;
    const a = Date.parse(s.startedAt);
    const b = Date.parse(s.finishedAt);
    if (Number.isFinite(a)) from = Math.min(from, a);
    if (Number.isFinite(b)) to = Math.max(to, b);
  }
  return { costUsd, ms: Number.isFinite(from) && to >= from ? to - from : 0 };
}

// ── The pairs of a test ────────────────────────────────────────────────────

export interface PairJudgeDeps {
  dataDir: string;
  /** Ask the judge once (the `judge-pair` workflow, through the verifier). */
  judge(ask: JudgeAsk, o: { test: string; budgetJob?: string; principal?: string }): Promise<JudgeAnswer>;
  /** Which side is X the first time. Default: a coin. */
  coin?(): boolean;
  /** A pair judged and its verdict written: its two replays' samples, to
   *  clear (src/replay-cleanup.ts). Awaited; a failure is logged, never the verdict's. */
  judged?(samples: string[]): Promise<unknown>;
  now?(): string;
}

export interface PairJudge {
  /** Record a replay that ended; judge the pair it completes. Resolves once
   *  that pair is judged (or at once when it completes none). */
  record(o: {
    test: string;
    case: string;
    side: Side;
    request: string;
    run: string;
    sample?: string;
    deliverable: ReplayDeliverable;
    dirs: PairReplay["dirs"];
    shots?: Record<string, string>;
    costUsd: number;
    ms: number;
    contaminated?: boolean;
    budgetJob?: string;
    principal?: string;
  }): Promise<PairVerdict | null>;
  view(test: string): Promise<PairsView | null>;
  /** The test's overall tally, for the wake when it is done. */
  summary(test: string): Promise<PairTally | null>;
}

const safe = (s: string) => encodeURIComponent(s);

export function createPairJudge(deps: PairJudgeDeps): PairJudge {
  const dir = join(deps.dataDir, "trials", "pairs");
  const file = (test: string) => join(dir, `${safe(test)}.json`);
  const now = deps.now ?? (() => new Date().toISOString());
  const coin = deps.coin ?? (() => Math.random() < 0.5);
  const queues = new Map<string, Promise<unknown>>();

  const read = async (test: string): Promise<PairsFile> => {
    try {
      const v = JSON.parse(await readFile(file(test), "utf-8")) as PairsFile;
      return { test, requests: v.requests ?? {}, replays: v.replays ?? [], verdicts: v.verdicts ?? [] };
    } catch {
      return { test, requests: {}, replays: [], verdicts: [] };
    }
  };
  const write = async (f: PairsFile) => {
    await mkdir(dir, { recursive: true });
    const tmp = `${file(f.test)}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(f, null, 2));
    await rename(tmp, file(f.test));
  };
  /** One change to a test's file at a time. */
  const queued = <T>(test: string, fn: () => Promise<T>): Promise<T> => {
    const prev = queues.get(test) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    queues.set(
      test,
      next.catch(() => {}),
    );
    return next;
  };

  const judgeOne = async (test: string, request: string, base: PairReplay, change: PairReplay, o: { budgetJob?: string; principal?: string }): Promise<PairVerdict> => {
    const stamp = { test, case: base.case, pair: base.k, base: base.run, change: change.run, cost: { base: base.costUsd, change: change.costUsd }, ms: { base: base.ms, change: change.ms }, at: now() };
    const first: Side = coin() ? "base" : "change";
    if (base.contaminated || change.contaminated) {
      const contaminated: Side | "both" = base.contaminated && change.contaminated ? "both" : base.contaminated ? "base" : "change";
      return { ...stamp, better: "same", reasons: ["", ""], first, contaminated };
    }
    const sides = { base, change };
    const other: Side = first === "base" ? "change" : "base";
    const a = await deps.judge({ request, x: sides[first], y: sides[other] }, { test, ...o });
    const b = await deps.judge({ request, x: sides[other], y: sides[first] }, { test, ...o });
    return { ...stamp, better: combine(first, a, b), reasons: [a.reason, b.reason], first };
  };

  return {
    async record(o) {
      // Recorded first, in the queue; judged outside it, so a slow judge holds no other replay.
      const ready = await queued(o.test, async () => {
        const f = await read(o.test);
        f.requests[o.case] ??= o.request;
        const k = f.replays.filter((r) => r.case === o.case && r.side === o.side).length;
        const mine: PairReplay = {
          case: o.case,
          side: o.side,
          k,
          run: o.run,
          ...(o.sample ? { sample: o.sample } : {}),
          dirs: o.dirs,
          deliverable: o.deliverable,
          ...(o.shots && Object.keys(o.shots).length ? { shots: o.shots } : {}),
          costUsd: o.costUsd,
          ms: o.ms,
          ...(o.contaminated ? { contaminated: true } : {}),
          at: now(),
        };
        f.replays.push(mine);
        await write(f);
        const other = f.replays.find((r) => r.case === o.case && r.side !== o.side && r.k === k);
        return other ? { request: f.requests[o.case]!, base: o.side === "base" ? mine : other, change: o.side === "change" ? mine : other } : null;
      });
      if (!ready) return null;
      const verdict = await judgeOne(o.test, ready.request, ready.base, ready.change, { ...(o.budgetJob ? { budgetJob: o.budgetJob } : {}), ...(o.principal ? { principal: o.principal } : {}) });
      await queued(o.test, async () => {
        const f = await read(o.test);
        if (!f.verdicts.some((v) => v.case === verdict.case && v.pair === verdict.pair)) f.verdicts.push(verdict);
        await write(f);
      });
      // Both folders read: the two replays go, their verdict and artifacts stay.
      const samples = [ready.base.sample, ready.change.sample].filter((x): x is string => !!x);
      if (samples.length && deps.judged) await deps.judged(samples).catch((err) => console.warn(`[pairs] ${o.test}: the judged replays were not cleared: ${err instanceof Error ? err.message : String(err)}`));
      return verdict;
    },

    async view(test) {
      const f = await read(test);
      if (!f.replays.length) return null;
      const cases = [...new Set(f.replays.map((r) => r.case))];
      const replayOf = (c: string, side: Side, k: number) => f.replays.find((r) => r.case === c && r.side === side && r.k === k);
      const paired = new Set(f.verdicts.flatMap((v) => [v.base, v.change]));
      return {
        cases: cases.map((c) => {
          const vs = f.verdicts.filter((v) => v.case === c).sort((a, b) => a.pair - b.pair);
          return {
            case: c,
            ...(f.requests[c] ? { request: f.requests[c] } : {}),
            tally: tally(vs, f.replays.filter((r) => r.case === c)),
            pairs: vs.map((v) => {
              const b = replayOf(c, "base", v.pair);
              const ch = replayOf(c, "change", v.pair);
              const empty: ReplayDeliverable = { artifacts: [], held: [], notes: [] };
              return {
                ...v,
                deliverables: { base: b?.deliverable ?? empty, change: ch?.deliverable ?? empty },
                ...(b?.shots || ch?.shots ? { shots: { ...(b?.shots ? { base: b.shots } : {}), ...(ch?.shots ? { change: ch.shots } : {}) } } : {}),
              };
            }),
          };
        }),
        overall: tally(f.verdicts, f.replays),
        waiting: f.replays.filter((r) => !paired.has(r.run)).length,
      };
    },

    async summary(test) {
      const f = await read(test);
      return f.replays.length ? tally(f.verdicts, f.replays) : null;
    },
  };
}
