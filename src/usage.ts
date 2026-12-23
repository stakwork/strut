/**
 * USAGE LINES (plans/organization-memory.md §4.3): how much each app and
 * each workflow was used, one `Usage` node per UTC day `ABOUT` it, so what a
 * workspace really uses is in the graph beside what it knows.
 *
 *   Usage ──ABOUT──▶ StrutApp | StrutWorkflow
 *   Person ──USED {last_day, days}──▶ StrutApp        members only
 *   StrutApp.usage_week   "14 people on 6 of the last 7 days; public, 212
 *                          visits, $18 earned"
 *
 * Nothing here counts as it happens. Each day is SUMMED from records strut
 * already keeps, so writing a day twice changes nothing:
 *
 *   calls, minutes, people, opens, crashes   the app's `.usage` file
 *                                            (src/apps/monitor.ts `day`)
 *   runs and their cost, by who launched     the run summaries
 *   them; visits
 *   earned                                   the ledger's charge of each run
 *
 * A run counts on the day it ENDED, as in the ledger, when its cost is known
 * and that day is still being written; its children do not count, since its
 * cost holds theirs. NOBODY'S USE is left out: a trial, a check, a load test's
 * person or token (docs/security.md "Load tests"), strut's own browser
 * looking at an app. A VISITOR IS A NUMBER: no line, link or sentence here
 * says who.
 *
 * THE PASS is strut's own, in process, hourly, like the retention sweep
 * (src/retention.ts) it starts and stops beside. Not a workflow: strut ships
 * those with their schedules off, and this must run on every box. It writes
 * from the last day it wrote up to today, so today's line grows, a day that
 * ended between two passes is finished by the next, and days strut was down
 * are caught up as far as the files go (30 days). A graph with no line yet
 * starts today: nothing is made up for before this shipped. Lines older than
 * 90 days are erased. Graph workspaces alone.
 */
import type { AppDay, AppMonitor } from "./apps/monitor.js";
import type { RunSummary } from "./core.js";
import type { GraphBackend } from "./graph/backend.js";
import type { NodeInput } from "./graph/node-writer.js";
import { personNode } from "./graph/projector.js";
import { USAGE_TYPE } from "./graph/seed-types.js";
import { microsToUsd, type LedgerStore } from "./payments/ledger.js";
import type { PeopleReader } from "./people.js";
import { launchedAt } from "./runs.js";
import type { RunStore } from "./store.js";
import type { WorkspaceStore } from "./workspace.js";

const DAY_MS = 86_400_000;
/** How long a line is kept. */
export const USAGE_KEEP_DAYS = 90;
/** The days the sentence speaks of. */
export const USAGE_WEEK_DAYS = 7;
/** The most days one pass catches up: how long the `.usage` files are kept. */
const CATCH_UP_DAYS = 30;
/** Runs are read newest first, as far back as those launched this long before
 *  the first day written: a run that took longer than this is not counted. */
const LONGEST_RUN_DAYS = 7;

/** Who launched a run. `person`: someone here, themself or through a chat. */
export type Launcher = "person" | "schedule" | "app" | "peer" | "public";

/** One run, as the lines count it. */
export interface CountedRun {
  runId: string;
  workflow: string;
  /** The app it was launched for, or whose page a visitor launched it from. */
  app?: string;
  by: Launcher;
  failed: boolean;
  cost: number;
  visitor?: string;
  /** Dollars it was charged. */
  earned: number;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayPlus = (day: string, n: number) => dayOf(Date.parse(day) + n * DAY_MS);

/** A finished run as the lines count it, or null when it is nobody's use:
 *  parked, another run's child, a trial, a check, or a load test's. */
export function countedRun(s: RunSummary, isTestPerson: (actor: string) => boolean): Omit<CountedRun, "earned"> | null {
  if (s.status === "waiting" || s.parentRunId || s.trial || s.origin === "verify" || s.via?.test) return null;
  if (s.actor && isTestPerson(s.actor)) return null;
  const app = s.app?.name ?? s.via?.app;
  const o = s.origin;
  return {
    runId: s.runId,
    workflow: s.workflow,
    ...(app ? { app } : {}),
    by: o === "schedule" || o === "app" || o === "peer" || o === "public" ? o : "person",
    failed: s.status === "error",
    cost: s.totals?.cost ?? 0,
    ...(s.visitor ? { visitor: s.visitor } : {}),
  };
}

/** The part of a line its runs give, for an app and a workflow alike. */
function runFields(runs: CountedRun[]): Record<string, unknown> {
  const count: Partial<Record<Launcher, number>> = {};
  const cost: Partial<Record<Launcher, number>> = {};
  for (const r of runs) {
    count[r.by] = (count[r.by] ?? 0) + 1;
    if (r.cost) cost[r.by] = dollars((cost[r.by] ?? 0) + r.cost);
  }
  return {
    run_count: runs.length,
    cost_usd: dollars(runs.reduce((n, r) => n + r.cost, 0)),
    runs_by_json: byKey(count),
    cost_by_json: byKey(cost),
    earned_usd: dollars(runs.reduce((n, r) => n + r.earned, 0)),
    visit_count: new Set(runs.flatMap((r) => (r.visitor ? [r.visitor] : []))).size,
  };
}
/** To a micro-dollar, as the ledger keeps money: a sum of floats taken in
 *  another order is the same number. */
const dollars = (n: number) => Math.round(n * 1e6) / 1e6;
const byKey = (o: object) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1))));

/** One line as it is written, or null for a day nobody used the subject. */
export function usageLine(subject: { kind: "app" | "workflow"; name: string }, day: string, runs: CountedRun[], app?: AppDay | null): NodeInput | null {
  if (!runs.length && !app) return null;
  const id = `${subject.kind}:${subject.name}`;
  const counts =
    subject.kind === "app"
      ? {
          call_count: app?.calls ?? 0,
          failed_count: app?.failed ?? 0,
          minutes_used: app?.minutes ?? 0,
          people_count: app?.people.length ?? 0,
          open_count: app?.opens ?? 0,
          visitor_open_count: app?.visitorOpens ?? 0,
          crash_count: app?.crashes ?? 0,
          visitor_crash_count: app?.visitorCrashes ?? 0,
        }
      : { call_count: runs.length, failed_count: runs.filter((r) => r.failed).length };
  if (!runs.length && !Object.values(counts).some((n) => n > 0)) return null;
  return {
    type: USAGE_TYPE,
    data: {
      usage_key: Buffer.from(id, "utf8").toString("hex"),
      usage_day: day,
      name: `${subject.name} ${day}`,
      usage_subject: id,
      ...counts,
      ...runFields(runs),
    },
  };
}

/** An app's last seven days, as the sentence says them. */
export interface UsageWeek {
  /** Members who used it, and the days any did. */
  people: number;
  peopleDays: number;
  /** Times its page was opened by visitors, and the days any did. */
  visits: number;
  visitDays: number;
  earned: number;
  /** Days it was used at all. */
  days: number;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const money = (usd: number) => (usd >= 10 ? `$${Math.round(usd).toLocaleString("en-US")}` : usd >= 0.01 ? `$${usd.toFixed(2)}` : "under $0.01");

/** The one plain sentence on an app: people and days first, never a count of
 *  calls (a page that polls makes thousands). Null when nobody used it. */
export function usageSentence(w: UsageWeek): string | null {
  const on = (days: number) => `on ${days} of the last ${USAGE_WEEK_DAYS} days`;
  const parts: string[] = [];
  if (w.people) parts.push(`${plural(w.people, "person", "people")} ${on(w.peopleDays)}`);
  if (w.visits || w.earned > 0) {
    parts.push(
      [
        "public",
        ...(w.visits ? [`${plural(w.visits, "visit")}${w.people ? "" : ` ${on(w.visitDays)}`}`] : []),
        ...(w.earned > 0 ? [`${money(w.earned)} earned`] : []),
      ].join(", "),
    );
  }
  if (!parts.length && w.days) parts.push(`used ${on(w.days)}`);
  return parts.length ? parts.join("; ") : null;
}

export interface UsageDeps {
  backend: GraphBackend;
  workspace: Pick<WorkspaceStore, "setAppUsageWeek">;
  store: Pick<RunStore, "listRuns" | "getRunSummary">;
  monitor: Pick<AppMonitor, "flush" | "day">;
  /** The ledger, when this strut has one: a read never makes it. */
  ledger: () => Promise<Pick<LedgerStore, "chargeOf"> | null>;
  isTestPerson: (actor: string) => boolean;
  people?: PeopleReader;
  now?: () => number;
  intervalMs?: number;
}

export interface UsageReport {
  /** The days written, oldest first. */
  days: string[];
  /** Lines written: new, or with a count that moved. */
  lines: number;
  /** `USED` links made or moved. */
  used: number;
  /** Lines erased, past `USAGE_KEEP_DAYS`. */
  erased: number;
}

export interface UsagePass {
  /** Write now. A second call while one runs joins it. */
  run(): Promise<UsageReport>;
  /** Write at once, then hourly. The timer is unref'd. */
  start(): void;
  /** No more passes; the one running ends at its next step. */
  stop(): Promise<void>;
}

export function createUsagePass(deps: UsageDeps): UsagePass {
  const { backend, store, monitor } = deps;
  const { namespace: ns, dialect: d } = backend;
  const now = deps.now ?? Date.now;
  let stopped = false;
  /** Ends a pass strut is closing under. Thrown, so no day is written from
   *  half its runs; the next boot's pass starts at the same day. */
  const goOn = () => {
    if (stopped) throw new Error("strut is stopping");
  };

  /** Each live node of a type by name. */
  const refsOf = async (type: "StrutApp" | "StrutWorkflow") => {
    const rows = await backend.query(`MATCH ${d.node("n", type, { namespace: "$ns" })} WHERE ${d.live("n")} RETURN n.name AS name, n.ref_id AS ref`, { ns });
    return new Map(rows.map((r) => [String(r["name"]), String(r["ref"])]));
  };
  const usage = d.node("u", USAGE_TYPE, { namespace: "$ns" });

  /** The days to write: from the last one written to today. */
  async function daysToWrite(today: string): Promise<string[]> {
    const [row] = await backend.query(`MATCH ${usage} WHERE ${d.live("u")} RETURN max(u.usage_day) AS day`, { ns });
    const last = typeof row?.["day"] === "string" ? row["day"] : today;
    const first = dayPlus(today, 1 - CATCH_UP_DAYS);
    const days: string[] = [];
    for (let day = last > first ? last : first; day < today; day = dayPlus(day, 1)) days.push(day);
    return [...days, today];
  }

  /** Every counted run that ended on one of `days`, by day. */
  async function runsEnded(days: string[], workflows: Iterable<string>): Promise<Map<string, CountedRun[]>> {
    const out = new Map<string, CountedRun[]>(days.map((day) => [day, []]));
    const oldest = Date.parse(days[0]!) - LONGEST_RUN_DAYS * DAY_MS;
    const ledger = await deps.ledger();
    for (const workflow of workflows) {
      goOn();
      for (const runId of await store.listRuns(workflow)) {
        const at = launchedAt({ runId });
        if (at !== undefined && at < oldest) break;
        const s = await store.getRunSummary(workflow, runId).catch(() => null);
        const on = s ? out.get(s.finishedAt.slice(0, 10)) : undefined;
        const run = s && on ? countedRun(s, deps.isTestPerson) : null;
        if (!run) continue;
        const charge = run.by === "public" ? await ledger?.chargeOf(runId, `workflow:${workflow}`) : undefined;
        on!.push({ ...run, earned: microsToUsd(charge?.usd ?? 0) });
      }
    }
    return out;
  }

  /** A day's lines, each `ABOUT` its subject: the ones that say something new. */
  async function writeLines(day: string, lines: Array<{ line: NodeInput; about: string }>): Promise<number> {
    const fields = Object.keys((await backend.schemas.schema(USAGE_TYPE))!.attributes);
    const rows = await backend.query(`MATCH ${d.node("u", USAGE_TYPE, { namespace: "$ns", usage_day: "$day" })} WHERE ${d.live("u")} RETURN ${d.project("u", fields)} AS p`, { ns, day });
    const held = new Map(rows.map((r) => [(r["p"] as Record<string, unknown>)["usage_key"], r["p"] as Record<string, unknown>]));
    const news = lines.filter(({ line }) => {
      const h = held.get(line.data["usage_key"]);
      return !h || Object.entries(line.data).some(([k, v]) => (typeof v === "number" ? Number(h[k] ?? NaN) : h[k]) !== v);
    });
    if (!news.length) return 0;
    // The line and its edge together, so a line is never left about nothing.
    await backend.tx(async (tx) => {
      const written = await backend.nodes.writeMany(news.map((n) => n.line), "upsert", { tx });
      await backend.edges.writeMany(written.map((w, i) => ({ edge: "ABOUT", source_ref_id: w.ref_id, target_ref_id: news[i]!.about })), tx);
    });
    return news.length;
  }

  /** A member used an app on `day`: their link's last day, and one day more.
   *  The same day again, or one before it, changes nothing. */
  async function writeUsed(day: string, actor: string, app: string): Promise<boolean> {
    const person = await personNode(backend, actor, deps.people);
    if (!person) return false;
    return backend.tx(async (tx) => {
      const held = (await backend.edgeEngine.liveEdgesOf(tx, person, "USED", true))?.edges.find((e) => e.other === app);
      if (!held) {
        await backend.edges.writeMany([{ edge: "USED", source_ref_id: person, target_ref_id: app, properties: { last_day: day, days: 1 } }], tx);
        return true;
      }
      if (String(held.props["last_day"] ?? "") >= day) return false;
      await backend.edges.update({ ref_id: held.edge_ref_id, edge: "USED" }, { set: { last_day: day, days: Number(held.props["days"] ?? 0) + 1 } }, { tx });
      return true;
    });
  }

  /** Each app's sentence, off its lines and its links. */
  async function writeSentences(today: string, apps: Iterable<string>): Promise<void> {
    const from = dayPlus(today, 1 - USAGE_WEEK_DAYS);
    const app = d.node("a", "StrutApp", { namespace: "$ns" });
    const lines = await backend.query(
      `MATCH ${usage}-[:ABOUT]->${app} WHERE ${d.live("u")} AND ${d.live("a")} AND u.usage_day >= $from
       RETURN a.name AS app, ${d.project("u", ["people_count", "visitor_open_count", "earned_usd", "call_count", "open_count", "run_count"])} AS p`,
      { ns, from },
    );
    const used = await backend.query(
      `MATCH ${d.node("p", "Person", { namespace: "$ns" })}-[r:USED]->${app} WHERE ${d.live("p")} AND ${d.live("a")} AND r.last_day >= $from
       RETURN a.name AS app, count(p) AS people`,
      { ns, from },
    );
    const weeks = new Map<string, UsageWeek>();
    const weekOf = (name: unknown) => {
      const key = String(name);
      const w = weeks.get(key) ?? { people: 0, peopleDays: 0, visits: 0, visitDays: 0, earned: 0, days: 0 };
      weeks.set(key, w);
      return w;
    };
    for (const row of lines) {
      const p = row["p"] as Record<string, unknown>;
      const n = (k: string) => Number(p[k] ?? 0);
      const w = weekOf(row["app"]);
      if (n("people_count")) w.peopleDays++;
      if (n("visitor_open_count")) w.visitDays++;
      if (n("people_count") + n("visitor_open_count") + n("call_count") + n("open_count") + n("run_count")) w.days++;
      w.visits += n("visitor_open_count");
      w.earned += n("earned_usd");
    }
    for (const row of used) weekOf(row["app"]).people = Number(row["people"] ?? 0);
    for (const name of apps) {
      const w = weeks.get(name);
      // Deleted since the pass began: its record is not there to write.
      await deps.workspace.setAppUsageWeek(name, w ? usageSentence(w) : null).catch((err: unknown) => console.warn(`[usage] ${name}: its week was not written: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  async function pass(): Promise<UsageReport> {
    const report: UsageReport = { days: [], lines: 0, used: 0, erased: 0 };
    // A graph with a `Usage` type of its own gets no lines of ours.
    if ((await backend.schemas.schema(USAGE_TYPE))?.key_spec !== "usage-usage_key-usage_day") return report;
    await monitor.flush();
    const today = dayOf(now());
    const apps = await refsOf("StrutApp");
    const workflows = await refsOf("StrutWorkflow");
    report.days = await daysToWrite(today);
    const runs = await runsEnded(report.days, workflows.keys());
    for (const day of report.days) {
      goOn();
      const byApp = new Map<string, CountedRun[]>();
      const byWorkflow = new Map<string, CountedRun[]>();
      for (const r of runs.get(day)!) {
        byWorkflow.set(r.workflow, [...(byWorkflow.get(r.workflow) ?? []), r]);
        if (r.app) byApp.set(r.app, [...(byApp.get(r.app) ?? []), r]);
      }
      const lines: Array<{ line: NodeInput; about: string }> = [];
      const people: Array<{ actor: string; app: string }> = [];
      for (const [name, about] of apps) {
        const counts = await monitor.day(name, day);
        const line = usageLine({ kind: "app", name }, day, byApp.get(name) ?? [], counts);
        if (line) lines.push({ line, about });
        for (const actor of counts?.people ?? []) people.push({ actor, app: about });
      }
      for (const [name, about] of workflows) {
        const line = usageLine({ kind: "workflow", name }, day, byWorkflow.get(name) ?? []);
        if (line) lines.push({ line, about });
      }
      // The lines first: a pass cut off between the two starts again at this
      // day, the last with a line.
      report.lines += await writeLines(day, lines);
      for (const p of people) if (await writeUsed(day, p.actor, p.app)) report.used++;
    }
    const old = await backend.query(`MATCH ${usage} WHERE ${d.live("u")} AND u.usage_day < $before RETURN u.ref_id AS ref`, { ns, before: dayPlus(today, -USAGE_KEEP_DAYS) });
    for (const row of old) if (await backend.nodes.deleteNode(String(row["ref"]))) report.erased++;
    await writeSentences(today, apps.keys());
    return report;
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<UsageReport> | undefined;
  const run = () => (running ??= pass().finally(() => (running = undefined)));
  return {
    run,
    start() {
      if (timer) return;
      const go = () => void run().catch((err) => stopped || console.warn("[usage] the usage lines were not written:", err));
      go();
      timer = setInterval(go, deps.intervalMs ?? 3_600_000);
      timer.unref?.();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
      await running?.catch(() => {});
    },
  };
}
