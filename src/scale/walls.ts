/**
 * The NUMBERS of a scale run and its WALLS (plans/scale-tests.md item 6),
 * pure: what every call and the target's pulse said, second by second, and
 * the moments they turned.
 *
 * - A SECOND: the people at it, the calls that ended in it, their p95, its
 *   errors by kind (a refusal by its budget), and the pulse's sample of it.
 * - The GOAL `{ p95Ms, errors }` is CLEARLY BROKEN once more errors than it
 *   allows have happened, or the p95 over the last `WINDOW_S` seconds has
 *   stayed above `p95Ms` for `BROKEN_S` seconds in a row.
 * - A WALL is a moment the numbers turned: the p95 over the window rose to
 *   twice where it settled (and at least `WALL_MIN_MS` more), an error of a
 *   kind not seen before, or memory that did not come back down after the
 *   load stopped. Each is lined up with the pulse at that moment against
 *   the seconds before it (which wait grew, which graph query took the
 *   time, the event loop, memory, the budgets that refused) and with the
 *   slowest calls just before it.
 */
import type { PulseSample } from "../pulse.js";
import { percentile, type End } from "./replay.js";

/** The p95 the goal and the walls read: over this many seconds. */
export const WINDOW_S = 10;
/** Seconds the windowed p95 stays above the goal before the goal is clearly broken. */
export const BROKEN_S = 10;
/** A p95 wall is at least this much above where p95 settled. */
export const WALL_MIN_MS = 200;
/** Walls a run names, at most: the first is the one to fix. */
export const WALLS_MAX = 6;
/** Memory left after the load this much above where it started (and `MEMORY_MIN` bytes) is a wall. */
export const MEMORY_LEFT = 1.25;
export const MEMORY_MIN = 32 * 1024 * 1024;

/** A call (or a sign-up, or a phone's play) as it ended. */
export interface Ended {
  app: string;
  journey: string;
  /** `step_run`'s type; `sign-up`; `play` for a phone's whole play. */
  type: string;
  /** When it was sent, epoch ms. */
  sent: number;
  ms: number;
  end: End | "expect";
  refused?: string;
  error?: string;
}

/** The kind an ended call counts under: a refusal by its budget, else its end. */
export function kindOf(c: Pick<Ended, "end" | "refused">): string | undefined {
  if (c.end === "ok") return undefined;
  return c.end === "refused" ? c.refused ?? "refused" : c.end;
}

/** One second of the run, as the wall draws its lines. */
export interface PulsePoint {
  /** Seconds from the run's start. */
  t: number;
  people: number;
  /** Calls that ended in the second, and their p95 (ms, the `ok` ones). */
  calls: number;
  p95: number;
  errors: number;
  /** The target's pulse in the second: event-loop p99 (ms), heap used
   *  (MB), CPU (%), requests in flight, its own requests' p95 (ms). */
  loop?: number;
  heapMb?: number;
  cpu?: number;
  inFlight?: number;
  httpP95?: number;
}

export interface Goal {
  p95Ms: number;
  errors: number;
}

/** A moment the numbers turned, lined up with the pulse. */
export interface Wall {
  /** Seconds from the run's start. */
  t: number;
  kind: "p95" | "errors" | "memory";
  /** What turned, in a line: "p95 180 ms → 2.4 s at 380 people". */
  what: string;
  people: number;
  p95?: number;
  /** The errors' kind (a refusal's budget) and how many by then. */
  errors?: { kind: string; n: number };
  /** The pulse at the moment against the seconds before it. */
  pulse: WallPulse;
  /** The slowest calls just before it. */
  slowest: Array<{ app: string; journey: string; type: string; ms: number; end: string }>;
}

export interface WallPulse {
  /** Event-loop p99, ms: before → at. */
  loop?: [number, number];
  /** Heap used, MB: before → at. */
  heapMb?: [number, number];
  cpu?: [number, number];
  /** The wait that grew most: its name, how many waited and ms in all, at the moment. */
  wait?: { name: string; count: number; ms: number; max: number };
  /** The graph query that took the most time at the moment. */
  query?: { query: string; count: number; ms: number; max: number; readsEvery?: true };
  /** The slowest single statement at the moment, in full. */
  slowestQuery?: { query: string; ms: number; plan?: string[]; readsEvery?: true };
  /** Budget refusals at the moment, by kind. */
  refused?: Record<string, number>;
  /** Public runs against their limit, at the moment. */
  runs?: { public: number; publicMax: number; inFlight: number };
}

/** A pulse sample placed on this strut's clock: `at` + `offset`. */
export interface Placed {
  at: number;
  sample: PulseSample;
}

/** The run's seconds from its calls, its people's spans and the pulse. */
export function secondsOf(o: { start: number; end: number; calls: readonly Ended[]; spans: ReadonlyArray<{ from: number; to: number }>; pulse: readonly Placed[] }): PulsePoint[] {
  const n = Math.max(0, Math.ceil((o.end - o.start) / 1000));
  const out: PulsePoint[] = [];
  const byEnd = new Map<number, Ended[]>();
  for (const c of o.calls) {
    // Second s is (start + s s, start + (s + 1) s]: a call by when it ended.
    const s = Math.ceil((c.sent + c.ms - o.start) / 1000) - 1;
    if (s < 0 || s >= n) continue;
    byEnd.set(s, [...(byEnd.get(s) ?? []), c]);
  }
  const pulseAt = new Map<number, PulseSample>();
  for (const p of o.pulse) {
    // A sample's `at` is the end of its second.
    const s = Math.ceil((p.at - o.start) / 1000) - 1;
    if (s >= 0 && s < n) pulseAt.set(s, p.sample);
  }
  for (let s = 0; s < n; s++) {
    const at = o.start + (s + 1) * 1000;
    const ended = byEnd.get(s) ?? [];
    const ok = ended.filter((c) => c.end === "ok").map((c) => c.ms).sort((a, b) => a - b);
    const p = pulseAt.get(s);
    out.push({
      t: s,
      people: o.spans.filter((x) => x.from < at && x.to >= at - 1000).length,
      calls: ended.length,
      p95: percentile(ok, 95),
      errors: ended.filter((c) => c.end !== "ok").length,
      ...(p
        ? {
            loop: round(p.loop.p99),
            heapMb: round(p.memory.heapUsed / 1e6),
            cpu: round(p.cpu),
            inFlight: p.http.inFlight,
            httpP95: round(p.http.p95),
          }
        : {}),
    });
  }
  return out;
}

const round = (n: number) => Math.round(n * 10) / 10;

/** The p95 of the `ok` calls that ended in the `WINDOW_S` seconds up to `at`. */
export function windowP95(calls: readonly Ended[], at: number, windowS = WINDOW_S): number {
  const ok = calls.filter((c) => c.end === "ok" && c.sent + c.ms <= at && c.sent + c.ms > at - windowS * 1000).map((c) => c.ms);
  return percentile(ok.sort((a, b) => a - b), 95);
}

/** The `ok` calls of the last `windowS` seconds, kept as they end: a run's
 *  p95 now, read each second without going over every call of the run. */
export function recentWindow(windowS = WINDOW_S) {
  const kept: Array<{ end: number; ms: number }> = [];
  return {
    add(c: Ended): void {
      if (c.end === "ok") kept.push({ end: c.sent + c.ms, ms: c.ms });
    },
    /** The p95 of the calls that ended in the window up to `now`. */
    p95(now: number): number {
      const from = now - windowS * 1000;
      let drop = 0;
      while (drop < kept.length && kept[drop]!.end <= from) drop++;
      if (drop) kept.splice(0, drop);
      return percentile(kept.filter((k) => k.end <= now).map((k) => k.ms).sort((a, b) => a - b), 95);
    },
  };
}

/** Watches the goal second by second: `check` says why once it is clearly broken. */
export function goalWatch(goal: Goal | undefined, o: { brokenS?: number } = {}) {
  const need = o.brokenS ?? BROKEN_S;
  let over = 0;
  return {
    /** The run so far — its errors, and the p95 over the last window — once a second. */
    check(now: { errors: number; p95: number }): string | undefined {
      if (!goal) return undefined;
      if (now.errors > goal.errors) return `${now.errors} error${now.errors === 1 ? "" : "s"}, more than the goal's ${goal.errors}`;
      over = now.p95 > goal.p95Ms ? over + 1 : 0;
      if (over >= need) return `p95 ${ms(now.p95)} for ${over} s, over the goal's ${ms(goal.p95Ms)}`;
      return undefined;
    },
  };
}

/** The windowed p95 at the end of each second, from per-second buckets:
 *  each second's `ok` durations sorted once, never the whole run per second. */
function windowedP95s(calls: readonly Ended[], start: number, n: number, windowS: number): number[] {
  const buckets: number[][] = Array.from({ length: n }, () => []);
  for (const c of calls) {
    if (c.end !== "ok") continue;
    const s = Math.ceil((c.sent + c.ms - start) / 1000) - 1;
    if (s >= 0 && s < n) buckets[s]!.push(c.ms);
  }
  const out: number[] = [];
  for (let s = 0; s < n; s++) {
    const window = buckets.slice(Math.max(0, s - windowS + 1), s + 1).flat().sort((a, b) => a - b);
    out.push(percentile(window, 95));
  }
  return out;
}

/** "180 ms", "2.4 s". */
export function ms(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`;
}

/**
 * The walls: each moment the numbers turned, lined up with the pulse and
 * the slowest calls. `loadEnd` is when the load stopped: memory still up a
 * cool-down later is a wall too.
 */
export function findWalls(o: { start: number; loadEnd: number; end: number; calls: readonly Ended[]; seconds: readonly PulsePoint[]; pulse: readonly Placed[]; windowS?: number }): Wall[] {
  const walls: Wall[] = [];
  const peopleAt = (t: number) => o.seconds[Math.min(Math.max(0, t), o.seconds.length - 1)]?.people ?? 0;
  const wall = (t: number, kind: Wall["kind"], what: string, extra: Partial<Wall> = {}): Wall => {
    const at = o.start + (t + 1) * 1000;
    return { t, kind, what, people: peopleAt(t), ...extra, pulse: pulseAt(o.pulse, at), slowest: slowestBefore(o.calls, at) };
  };

  // p95: where it settled (the lowest windowed p95 once calls are coming
  // back), then each time it doubles from there.
  let settled: number | undefined;
  let level: number | undefined;
  const windowed = windowedP95s(o.calls, o.start, o.seconds.length, o.windowS ?? WINDOW_S);
  for (let t = 0; t < o.seconds.length; t++) {
    const at = o.start + (t + 1) * 1000;
    if (at > o.loadEnd + 1000) break;
    const p95 = windowed[t]!;
    if (!p95) continue;
    if (settled === undefined || (level === undefined && p95 < settled)) settled = p95;
    const from = level ?? settled;
    if (p95 >= 2 * from && p95 - from >= WALL_MIN_MS) {
      walls.push(wall(t, "p95", `p95 ${ms(from)} → ${ms(p95)} at ${peopleAt(t)} people`, { p95 }));
      level = p95;
    }
  }

  // Errors: the first of each kind (a refusal by its budget).
  const firsts = new Map<string, { at: number; n: number }>();
  for (const c of o.calls) {
    const kind = kindOf(c);
    if (!kind) continue;
    const ended = c.sent + c.ms;
    const f = firsts.get(kind);
    firsts.set(kind, f ? { at: Math.min(f.at, ended), n: f.n + 1 } : { at: ended, n: 1 });
  }
  for (const [kind, f] of firsts) {
    const t = Math.max(0, Math.ceil((f.at - o.start) / 1000) - 1);
    walls.push(wall(t, "errors", `${kind}: ${f.n} from ${peopleAt(t)} people on`, { errors: { kind, n: f.n } }));
  }

  // Memory that did not come back down after the load stopped.
  const before = o.pulse.filter((p) => p.at > o.start - 15_000 && p.at <= o.start + 5_000);
  const after = o.pulse.filter((p) => p.at > o.loadEnd && p.at <= o.end).slice(-5);
  if (before.length && after.length) {
    const from = Math.min(...before.map((p) => p.sample.memory.heapUsed));
    const left = Math.min(...after.map((p) => p.sample.memory.heapUsed));
    if (left > from * MEMORY_LEFT && left - from > MEMORY_MIN) {
      const t = Math.max(0, Math.floor((o.end - o.start) / 1000) - 1);
      walls.push(wall(t, "memory", `heap ${Math.round(from / 1e6)} MB → ${Math.round(left / 1e6)} MB, still up after the load stopped`));
    }
  }
  return walls.sort((a, b) => a.t - b.t).slice(0, WALLS_MAX);
}

/** The pulse at `at` (the seconds up to it) against the seconds before. */
export function pulseAt(pulse: readonly Placed[], at: number, spanMs = 5_000): WallPulse {
  const now = pulse.filter((p) => p.at > at - spanMs && p.at <= at + 1000).map((p) => p.sample);
  const was = pulse.filter((p) => p.at > at - 3 * spanMs && p.at <= at - spanMs).map((p) => p.sample);
  if (!now.length) return {};
  const max = (xs: PulseSample[], f: (s: PulseSample) => number) => (xs.length ? round(Math.max(...xs.map(f))) : 0);
  const out: WallPulse = {
    loop: [max(was, (s) => s.loop.p99), max(now, (s) => s.loop.p99)],
    heapMb: [max(was, (s) => s.memory.heapUsed / 1e6), max(now, (s) => s.memory.heapUsed / 1e6)],
    cpu: [max(was, (s) => s.cpu), max(now, (s) => s.cpu)],
  };
  // The wait that grew most.
  const waits = (xs: PulseSample[]) => {
    const m = new Map<string, { count: number; ms: number; max: number }>();
    for (const s of xs) for (const [name, w] of Object.entries(s.waits)) {
      const a = m.get(name) ?? { count: 0, ms: 0, max: 0 };
      m.set(name, { count: a.count + w.count, ms: a.ms + w.ms, max: Math.max(a.max, w.max) });
    }
    return m;
  };
  const wNow = waits(now);
  const wWas = waits(was);
  const grew = [...wNow].map(([name, w]) => ({ name, ...w, grew: w.ms - (wWas.get(name)?.ms ?? 0) })).sort((a, b) => b.grew - a.grew)[0];
  if (grew && grew.ms > 0) out.wait = { name: grew.name, count: grew.count, ms: Math.round(grew.ms), max: Math.round(grew.max) };
  // The query that took the most time, merged by fingerprint.
  const queries = new Map<string, { query: string; count: number; ms: number; max: number; readsEvery?: true }>();
  for (const s of now) for (const q of s.graph.queries) {
    const a = queries.get(q.query) ?? { query: q.query, count: 0, ms: 0, max: 0 };
    queries.set(q.query, { ...a, count: a.count + q.count, ms: a.ms + q.ms, max: Math.max(a.max, q.max), ...(q.readsEvery || a.readsEvery ? { readsEvery: true as const } : {}) });
  }
  const top = [...queries.values()].sort((a, b) => b.ms - a.ms)[0];
  if (top) out.query = { ...top, ms: Math.round(top.ms), max: Math.round(top.max) };
  const slow = now.flatMap((s) => s.graph.slowest).sort((a, b) => b.ms - a.ms)[0];
  if (slow) out.slowestQuery = { query: slow.query, ms: Math.round(slow.ms), ...(slow.plan ? { plan: slow.plan } : {}), ...(slow.readsEvery ? { readsEvery: true as const } : {}) };
  const refused: Record<string, number> = {};
  for (const s of now) for (const [k, n] of Object.entries(s.refused)) refused[k] = (refused[k] ?? 0) + n;
  if (Object.keys(refused).length) out.refused = refused;
  const last = now[now.length - 1]!;
  out.runs = { public: last.runs.public, publicMax: last.runs.publicMax, inFlight: last.runs.inFlight };
  return out;
}

/** The slowest calls that ended in the window before `at`. */
function slowestBefore(calls: readonly Ended[], at: number, n = 3): Wall["slowest"] {
  return calls
    .filter((c) => c.type !== "play" && c.sent + c.ms <= at && c.sent + c.ms > at - WINDOW_S * 1000)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, n)
    .map((c) => ({ app: c.app, journey: c.journey, type: c.type, ms: c.ms, end: kindOf(c) ?? "ok" }));
}
