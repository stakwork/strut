/**
 * The PULSE (plans/scale-tests.md item 1): the box's health every second,
 * the last 10 minutes of it in a ring in memory. `GET /health/pulse`
 * answers it, behind the gate, so an admin, Jamie or a scale run on
 * another strut (through the peer link) can read it on any day.
 *
 * One per process: it measures the process (its event loop, memory and
 * CPU) and what every strut in it does. The code being measured reports
 * with plain calls, wherever it is:
 *
 *   - `graphQueried(cypher, ms, explain?)`: every graph statement, timed
 *     where the driver runs it (`graph/bolt.ts`, `graph/ladybug/db.ts`,
 *     the model's own Cypher in `graph/query.ts`), so both backends and
 *     every reader count. Statements are grouped by FINGERPRINT (their
 *     Cypher with literal values stripped). One slower than `slowMs`
 *     (200 ms) is EXPLAINed once per fingerprint; a plan that scans a
 *     whole label (`NodeByLabelScan`, `AllNodesScan` on Neo4j;
 *     `SCAN_NODE_TABLE` on a LadybugDB file, where every node is one
 *     table) is flagged `readsEvery`.
 *   - `waited(name, ms)`: every place that makes people queue (a queue of
 *     one, a lock, a fixed delay) says how long something waited in it.
 *     A new queue reports too: that is the convention.
 *   - `refused(kind)`: a budget said no (`address.requests`, `person.day`,
 *     `public-runs.full`, …). A budget calls it through `budgetRefusal`,
 *     which also builds its answer `{ error, budget }`: the name a client
 *     reads is the one the pulse counts, from one call.
 *   - `modelCall()`: a model call began; the function it returns ends it.
 *   - `httpStarted()`: a request came in; the function it returns ends it
 *     with its status.
 *
 * Each hook does nothing until a strut `watch`es: a script that opens a
 * graph and nothing else keeps no counts. `watch` gives what only a strut
 * knows (its runs, its data dir); the first starts the sampler, the last
 * one gone stops it. The ring is never written to disk: a restart starts
 * it empty.
 */
import { statfs } from "node:fs/promises";
import { monitorEventLoopDelay, PerformanceObserver, type IntervalHistogram } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";

/** What one second looked like. Times are ms, sizes bytes. */
export interface PulseSample {
  /** Epoch ms: the end of the second. */
  at: number;
  /** Event-loop delay beyond its 10 ms timer, over the second. */
  loop: { p50: number; p99: number; max: number };
  memory: { heapUsed: number; heapLimit: number; rss: number; gcMs: number };
  /** The process's CPU, % of one core (above 100 with worker threads). */
  cpu: number;
  /** `inFlight` at the second's end; `done` by status class (`2xx`, …);
   *  `p95` of the requests that ended in it. */
  http: { inFlight: number; done: Record<string, number>; p95: number };
  /** Runs in flight in this process; public runs in flight against their
   *  limit (`STRUT_PUBLIC_RUNS_MAX`: past it a launch is refused, counted
   *  in `refused`); conversations with a wake waiting for their turn. */
  runs: { inFlight: number; public: number; publicMax: number; wakesPending: number };
  /** Per named queue or lock: how many waited a millisecond or more, how
   *  long in all, the longest. */
  waits: Record<string, PulseWait>;
  graph: PulseGraph;
  /** Budget refusals by kind. */
  refused: Record<string, number>;
  /** Model calls: in flight at the second's end; ended in it, and their p95. */
  models: { inFlight: number; done: number; p95: number };
  /** Free bytes under the data dir; null until first read. */
  disk: { free: number | null };
}

export interface PulseWait {
  count: number;
  ms: number;
  max: number;
}

export interface PulseQuery {
  /** The fingerprint, cut to `QUERY_CHARS`. */
  query: string;
  count: number;
  ms: number;
  max: number;
  /** Its plan scans a whole label (known once it was EXPLAINed). */
  readsEvery?: true;
}

export interface PulseSlow {
  /** The whole fingerprint. */
  query: string;
  ms: number;
  /** Its plan's operators, top down, once EXPLAINed. */
  plan?: string[];
  readsEvery?: true;
}

export interface PulseGraph {
  count: number;
  ms: number;
  /** The fingerprints that took longest in the second, most first. */
  queries: PulseQuery[];
  /** The slowest single statements of the second, in full. */
  slowest: PulseSlow[];
}

/** What a strut tells the pulse. */
export interface PulseSource {
  dataDir: string;
  runs(): { inFlight: number; public: number; publicMax: number; wakesPending: number };
}

export interface PulseOptions {
  /** Samples kept (default 600: ten minutes). */
  keep?: number;
  /** A statement this slow is EXPLAINed (default 200 ms). */
  slowMs?: number;
  /** The sampler's period (default 1000 ms); 0 keeps no timer (tests call `tick`). */
  intervalMs?: number;
}

export interface Pulse {
  watch(source: PulseSource): () => void;
  /** The samples after `since` (epoch ms), oldest first; all of them without. */
  samples(since?: number): PulseSample[];
  graphQueried(cypher: string, ms: number, explain?: () => Promise<string[]>): void;
  waited(name: string, ms: number): void;
  refused(kind: string): void;
  modelCall(): () => void;
  httpStarted(): (status: number) => void;
  /** Close the second into a sample (the sampler calls it). */
  tick(now?: number): PulseSample;
}

/** Fingerprints listed a second, at most. */
const QUERIES_MAX = 10;
/** Slowest statements listed a second. */
const SLOWEST_MAX = 3;
/** A fingerprint as `queries` lists it, at most. */
const QUERY_CHARS = 300;
/** Plans remembered, by fingerprint. */
const PLANS_MAX = 1000;
/** Durations kept a second for a p95; more are counted, not ranked. */
const DURATIONS_MAX = 50_000;
/** The event-loop timer's period, subtracted from what it measures. */
const LOOP_RESOLUTION_MS = 10;

/** A statement with its literal values stripped: what groups it. */
export function fingerprint(cypher: string): string {
  return cypher
    .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "?")
    .replace(/\b\d+(?:\.\d+)?\b/g, "?")
    .replace(/\[\s*\?(?:\s*,\s*\?)*\s*\]/g, "[?]")
    .replace(/\s+/g, " ")
    .trim();
}

/** Operators that read every record of a label. */
export function readsEvery(plan: readonly string[]): boolean {
  return plan.some((op) => op === "NodeByLabelScan" || op === "AllNodesScan" || op === "SCAN_NODE_TABLE");
}

/** A LadybugDB `EXPLAIN`'s answer (one row, its plan drawn as boxes) as its
 *  operators, top down. Each name is a copy: a match of 13 characters or
 *  more (`RESULT_COLLECTOR`) is a slice of the text it was found in, and a
 *  kept plan would keep that whole drawing, hundreds of kB, with it. */
export function ladybugPlan(rows: ReadonlyArray<Record<string, unknown>>): string[] {
  const text = rows.map((r) => Object.values(r).join("\n")).join("\n");
  return [...text.matchAll(/│\s*([A-Z][A-Z0-9_]*)\[\d+\]\s*│/g)].map((m) => Buffer.from(m[1]!, "latin1").toString("latin1"));
}

/** A Neo4j plan (`summary.plan`) as its operators, top down. */
export function neo4jPlan(plan: unknown): string[] {
  const out: string[] = [];
  const walk = (p: unknown) => {
    if (!p || typeof p !== "object") return;
    const op = (p as { operatorType?: unknown }).operatorType;
    if (typeof op === "string") out.push(op.split("@")[0]!);
    for (const c of ((p as { children?: unknown[] }).children ?? [])) walk(c);
  };
  walk(plan);
  return out;
}

function p95(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!);
}

const round = (n: number) => Math.round(n * 10) / 10;

export function createPulse(o: PulseOptions = {}): Pulse {
  const keep = o.keep ?? 600;
  const slowMs = o.slowMs ?? 200;
  const intervalMs = o.intervalMs ?? 1000;
  const sources = new Set<PulseSource>();
  const ring: PulseSample[] = [];
  const plans = new Map<string, { plan: string[]; readsEvery?: true }>();
  const explaining = new Set<string>();

  // The second being counted.
  let httpInFlight = 0;
  let httpDone: Record<string, number> = {};
  let httpMs: number[] = [];
  let modelsInFlight = 0;
  let modelMs: number[] = [];
  let modelsDone = 0;
  let waits: Record<string, PulseWait> = {};
  let refusals: Record<string, number> = {};
  let graphCount = 0;
  let graphMs = 0;
  let queries = new Map<string, { count: number; ms: number; max: number }>();
  let slowest: Array<{ fp: string; ms: number }> = [];
  let gcMs = 0;

  // The process's own measures, live while anyone watches.
  let timer: ReturnType<typeof setInterval> | undefined;
  let loop: IntervalHistogram | undefined;
  let gc: PerformanceObserver | undefined;
  let cpuAt = { usage: process.cpuUsage(), at: performance.now() };
  let diskFree: number | null = null;
  let diskReading = false;

  const active = () => sources.size > 0;

  const start = () => {
    loop = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
    loop.enable();
    gc = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) gcMs += e.duration;
    });
    try {
      gc.observe({ entryTypes: ["gc"] });
    } catch {
      gc = undefined;
    }
    cpuAt = { usage: process.cpuUsage(), at: performance.now() };
    if (intervalMs > 0) {
      timer = setInterval(() => void pulse.tick(), intervalMs);
      timer.unref?.();
    }
  };
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    loop?.disable();
    loop = undefined;
    gc?.disconnect();
    gc = undefined;
  };

  const readDisk = () => {
    const dir = [...sources][0]?.dataDir;
    if (!dir || diskReading) return;
    diskReading = true;
    statfs(dir)
      .then((s) => (diskFree = Number(s.bavail) * Number(s.bsize)))
      .catch(() => undefined)
      .finally(() => (diskReading = false));
  };

  const explain = (fp: string, run: () => Promise<string[]>) => {
    if (plans.has(fp) || explaining.has(fp)) return;
    explaining.add(fp);
    run()
      .then((plan) => {
        if (plans.size >= PLANS_MAX) plans.delete(plans.keys().next().value!);
        plans.set(fp, { plan, ...(readsEvery(plan) ? { readsEvery: true as const } : {}) });
      })
      .catch(() => {
        // A statement EXPLAIN cannot take (a schema change, a CALL): no plan.
        if (plans.size >= PLANS_MAX) plans.delete(plans.keys().next().value!);
        plans.set(fp, { plan: [] });
      })
      .finally(() => explaining.delete(fp));
  };

  const pulse: Pulse = {
    watch(source) {
      const first = !active();
      sources.add(source);
      if (first) start();
      readDisk();
      return () => {
        if (!sources.delete(source)) return;
        if (!active()) stop();
      };
    },

    samples(since) {
      return since === undefined ? [...ring] : ring.filter((s) => s.at > since);
    },

    graphQueried(cypher, ms, run) {
      if (!active()) return;
      const fp = fingerprint(cypher);
      graphCount++;
      graphMs += ms;
      const q = queries.get(fp);
      if (q) {
        q.count++;
        q.ms += ms;
        q.max = Math.max(q.max, ms);
      } else queries.set(fp, { count: 1, ms, max: ms });
      if (slowest.length < SLOWEST_MAX || ms > slowest[slowest.length - 1]!.ms) {
        slowest.push({ fp, ms });
        slowest.sort((a, b) => b.ms - a.ms);
        if (slowest.length > SLOWEST_MAX) slowest.length = SLOWEST_MAX;
      }
      if (run && ms >= slowMs) explain(fp, run);
    },

    waited(name, ms) {
      if (!active() || !(ms >= 1)) return;
      const w = (waits[name] ??= { count: 0, ms: 0, max: 0 });
      w.count++;
      w.ms += ms;
      w.max = Math.max(w.max, ms);
    },

    refused(kind) {
      if (!active()) return;
      refusals[kind] = (refusals[kind] ?? 0) + 1;
    },

    modelCall() {
      if (!active()) return () => undefined;
      const t0 = performance.now();
      modelsInFlight++;
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        modelsInFlight--;
        modelsDone++;
        if (modelMs.length < DURATIONS_MAX) modelMs.push(performance.now() - t0);
      };
    },

    httpStarted() {
      if (!active()) return () => undefined;
      const t0 = performance.now();
      httpInFlight++;
      let ended = false;
      return (status) => {
        if (ended) return;
        ended = true;
        httpInFlight--;
        const cls = `${Math.floor(status / 100)}xx`;
        httpDone[cls] = (httpDone[cls] ?? 0) + 1;
        if (httpMs.length < DURATIONS_MAX) httpMs.push(performance.now() - t0);
      };
    },

    tick(now = Date.now()) {
      const ms = (ns: number) => round(Math.max(0, ns / 1e6 - LOOP_RESOLUTION_MS));
      const hasLoop = !!loop && loop.count > 0;
      const loopNow = hasLoop ? { p50: ms(loop!.percentile(50)), p99: ms(loop!.percentile(99)), max: ms(loop!.max) } : { p50: 0, p99: 0, max: 0 };
      loop?.reset();

      const cpuNow = { usage: process.cpuUsage(), at: performance.now() };
      const used = cpuNow.usage.user - cpuAt.usage.user + (cpuNow.usage.system - cpuAt.usage.system);
      const elapsed = (cpuNow.at - cpuAt.at) * 1000;
      cpuAt = cpuNow;

      const mem = process.memoryUsage();
      let inFlight = 0;
      let pub = 0;
      let pubMax = 0;
      let wakesPending = 0;
      for (const s of sources) {
        const r = s.runs();
        inFlight += r.inFlight;
        pub += r.public;
        pubMax += r.publicMax;
        wakesPending += r.wakesPending;
      }

      const listed = [...queries.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, QUERIES_MAX);
      const sample: PulseSample = {
        at: now,
        loop: loopNow,
        memory: { heapUsed: mem.heapUsed, heapLimit: getHeapStatistics().heap_size_limit, rss: mem.rss, gcMs: round(gcMs) },
        cpu: elapsed > 0 ? round((used / elapsed) * 100) : 0,
        http: { inFlight: httpInFlight, done: httpDone, p95: p95(httpMs) },
        runs: { inFlight, public: pub, publicMax: pubMax, wakesPending },
        waits: Object.fromEntries(Object.entries(waits).map(([k, w]) => [k, { count: w.count, ms: round(w.ms), max: round(w.max) }])),
        graph: {
          count: graphCount,
          ms: round(graphMs),
          queries: listed.map(([fp, q]) => ({
            query: fp.length > QUERY_CHARS ? `${fp.slice(0, QUERY_CHARS - 1)}…` : fp,
            count: q.count,
            ms: round(q.ms),
            max: round(q.max),
            ...(plans.get(fp)?.readsEvery ? { readsEvery: true as const } : {}),
          })),
          slowest: slowest.map(({ fp, ms: t }) => {
            const known = plans.get(fp);
            return { query: fp, ms: round(t), ...(known?.plan.length ? { plan: known.plan } : {}), ...(known?.readsEvery ? { readsEvery: true as const } : {}) };
          }),
        },
        refused: refusals,
        models: { inFlight: modelsInFlight, done: modelsDone, p95: p95(modelMs) },
        disk: { free: diskFree },
      };

      httpDone = {};
      httpMs = [];
      modelMs = [];
      modelsDone = 0;
      waits = {};
      refusals = {};
      graphCount = 0;
      graphMs = 0;
      queries = new Map();
      slowest = [];
      gcMs = 0;
      readDisk();

      ring.push(sample);
      if (ring.length > keep) ring.splice(0, ring.length - keep);
      return sample;
    },
  };
  return pulse;
}

/** The process's pulse, which `GET /health/pulse` reads. */
export const pulse = createPulse();
export const graphQueried: Pulse["graphQueried"] = (cypher, ms, explain) => pulse.graphQueried(cypher, ms, explain);
export const waited: Pulse["waited"] = (name, ms) => pulse.waited(name, ms);
export const refused: Pulse["refused"] = (kind) => pulse.refused(kind);

/** A budget's refusal as its answer carries it: the words, and the
 *  budget's name (`budget`, specs/API.md "Budgets"). */
export interface BudgetRefusal {
  error: string;
  budget: string;
}

/** A budget said no: counted in the pulse under `budget`, and the answer
 *  naming it, from one call so the two cannot drift. */
export function budgetRefusal(budget: string, error: string): BudgetRefusal {
  refused(budget);
  return { error, budget };
}
export const modelCall: Pulse["modelCall"] = () => pulse.modelCall();
