/**
 * What an app costs the server (the MONITOR): every `step_run` a page makes
 * (src/apps/tools.ts) is counted here, per app — so a person sees an app
 * that hammers the backend before it hurts, and the builder, which reads
 * the same report through `app/get`, sees what to fix.
 *
 * Counted: calls, failures (a refusal or the step's own error), the bytes
 * of the results, the server time — per minute, per version, by step type,
 * reported for the last hour and the last day. Judged: five patterns, each
 * a WARNING with what was seen at its worst and what to do instead —
 *
 *   fanout   one page calling one step type for many different configs in
 *            a burst: a loop over results, a call per item, where one step
 *            (or workflow) could gather what the view needs in one call
 *   repeat   the same call, config and all, many times a minute: polling
 *            too fast, or one query per component
 *   volume   more calls in a minute or an hour than any view needs
 *   bytes    more result data in a minute than any view shows
 *   failing  one call failing over and over: a retry loop
 *
 * — counted in tumbling windows (O(1) a call; a burst across a boundary is
 * still caught by whichever side holds most of it). A warning belongs to the
 * VERSION that caused it: a fix published (and live) starts clean, and the
 * UI's dot reads the live version's alone. A page and its viewer are one
 * caller: a burst is counted per (version, viewer, type), so thirty people
 * opening one dashboard is not a loop; the volume rules count the version's
 * calls whoever made them — but a WORKER's step's (`perViewer`, a package's
 * worker steps) per viewer: a worker app's calls grow
 * with its workers, and one worker calling too often is what to catch.
 *
 * KEPT ON DISK, so a restart loses next to nothing: with a `root` (the apps
 * root under dataDir) every app gets `<app>/.usage/<YYYY-MM-DD>.jsonl` (UTC;
 * a dot folder, so no nested app name can be it), one line per minute and
 * version — `{ at, version, types: { "<type>": [calls, errors, bytes, ms] } }`,
 * a minute's counts possibly over a few lines, summed on read — and one
 * `{ warning }` line, the whole warning, written the moment it first fires
 * and, when it fired again or its peak moved, with the next write. Writes go
 * out every `flushEveryMs` (15 s) and on `close()`: what a crash loses is the
 * last few seconds of counts and the short windows' progress (10 s, 1 min),
 * never a warning. What the disk would not take waits for the next write.
 * The first touch of an app reads its last day back — the minute and hour
 * volume counts rebuilt from it — and files older than `keepDays` (30) are
 * deleted. The write load follows the minutes an app is used, never its
 * calls. Without a root, memory only (a test, a host with no dataDir).
 *
 * Beside them, WHOSE USE the day was (plans/organization-memory.md §4.3),
 * for the usage line written about each app (src/usage.ts): the members who
 * used it, each there once a day and by a tag, never a name (`personTag`), a
 * member who opened its page or did something in it (`AppCall.did`), never one
 * whose open tab only reads; how often its page was opened, by members and by
 * visitors; and how many crashes visitors' pages reported, with the day's
 * first few messages. A VISITOR IS A
 * NUMBER here: no key, address, visit or stack is written, and those messages
 * are the only words of one's: each cut and written once, and past
 * `VISITOR_CRASH_MESSAGES` a day only the count is. A visitor still makes a
 * file longer the way anyone does, by calling: a refused call is counted under
 * its step's type, so one address going through every step there is writes
 * about 17 KB a minute. So no visitor's page load reads a file (`opened`).
 * They go out with the counts, as `{ use: { people, opens, crashes, messages } }`
 * lines of what is new since the last. A call that is nobody's use (`use: false`: a
 * load test's, strut's own browser looking at the app) is load like any
 * other, so it is counted, on a minute line of its own that says
 * `use: false`; `day()` leaves it out. A look by a run that replays a past
 * job (`RunTrial.cut`) reaches no monitor: nothing of it is written.
 *
 * And a LOG of the calls themselves (plans/app-calls.md): per app and
 * viewer, each call's start, version, type, status, time, the door's time
 * before it, size, error and config (redacted, a file in it as its size,
 * and cut), for `app/calls` —
 * what a person's open page did, in any host, read back by that person's
 * own runs. In memory only, for an hour, `APP_CALL_LOG`'s caps; it counts
 * nothing, and an anonymous visitor's calls (`log: false`) are not in it.
 */
import { createHash, type Hash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rm, stat, truncate, unlink } from "node:fs/promises";
import { join } from "node:path";
import { appDir } from "./files.js";

/** How a `step_run` ended: it ran (`ok`), its grants or hosts refused it
 *  (`refused`), the step failed (`error`), or a host's config is one the
 *  step's input does not take, so it never ran (`invalid`: the host door's
 *  400, plans/people-and-hosts.md §3). */
export type AppCallStatus = "ok" | "refused" | "error" | "invalid";

/** One `step_run`, as the door saw it. */
export interface AppCall {
  app: string;
  version: string;
  /** The bare step type. */
  type: string;
  config?: unknown;
  /** The connection's actor; absent on an open dev strut. */
  viewer?: string;
  status: AppCallStatus;
  ms: number;
  /** How long the request was at strut before the step started: the gate,
   *  the door building its tools. Absent where the door did not stamp it. */
  doorMs?: number;
  /** The result's JSON length; 0 for a call that did not succeed. */
  bytes: number;
  /** A refusal's or a failure's message. */
  error?: string;
  /** false: counted, never logged — an anonymous visitor's, which no run
   *  could read back. */
  log?: false;
  /** Whose call it is: a member's (`viewer` names them), or a visitor's,
   *  signed in or not, who is never named. Absent: neither (a host's
   *  account, an open dev strut's page). */
  from?: "member" | "visitor";
  /** It wrote something or started a run, so whoever made it used the app
   *  that day. A read says nothing: an open tab polls with nobody there. */
  did?: true;
  /** false: nobody's use of the app (a load test's, app/look's). */
  use?: false;
}

/** One opening of an app's page, as the route that served it saw it. */
export interface AppOpen {
  app: string;
  from: "member" | "visitor";
  /** The member, when the request named one. Never a visitor. */
  viewer?: string;
}

/** What one UTC day of an app's use came to (`day()`), a load test's calls
 *  and strut's own looks left out. */
export interface AppDay {
  calls: number;
  failed: number;
  /** Minutes with at least one call. */
  minutes: number;
  /** The members who opened it or did something in it, each by a tag
   *  (`AppMonitorOptions.personTag`): enough to count one once. */
  people: string[];
  /** Times its page was served: to members, to visitors. */
  opens: number;
  visitorOpens: number;
  /** Crashes its page reported: members', and visitors', of which the day's
   *  first messages are all that is kept. */
  crashes: number;
  visitorCrashes: number;
  visitorErrors: string[];
}

/** One call as the log keeps it, as `app/calls` reads it. */
export interface AppLoggedCall {
  /** When the step started. */
  at: string;
  /** ms since the first call in the list started: a gap shows at a glance. */
  t: number;
  version: string;
  type: string;
  status: AppCallStatus;
  ms: number;
  doorMs?: number;
  bytes: number;
  error?: string;
  /** The config, its step's `redact` fields hidden and a long string (a
   *  photo, a file) as its size, cut to `configChars`. */
  config?: string;
}

/** `app/calls`: one viewer's calls on one app, oldest first. */
export interface AppCallLog {
  app: string;
  calls: AppLoggedCall[];
  /** Earlier calls in the window that `limit` left out. */
  more?: number;
}

/** The log's caps (plans/app-calls.md, ruled 2026-11-21): an hour, 1000
 *  calls a viewer, 50 viewers an app (the one seen least recently goes
 *  first) — a page polling three live queries stays readable for ten
 *  minutes, at most ~15 MB for one app. */
export const APP_CALL_LOG = { keepMs: 60 * 60_000, perViewer: 1000, viewers: 50, configChars: 200, errorChars: 500, limit: 100 } as const;

export type AppWarningKind = "fanout" | "repeat" | "volume" | "bytes" | "failing";

export interface AppWarning {
  kind: AppWarningKind;
  version: string;
  /** volume: counted per viewer, over the worker steps (`perViewer`). */
  perViewer?: true;
  /** The step type, for every kind but volume and bytes. */
  type?: string;
  /** The window it is counted in. */
  window: "10s" | "1m" | "1h";
  /** The most seen in one window: calls, or bytes for `bytes`. */
  peak: number;
  /** fanout: the most different configs in one window. */
  distinct?: number;
  /** How often it fired: once a window for each caller it caught. */
  times: number;
  firstAt: string;
  lastAt: string;
  /** What happened, one line. */
  message: string;
  /** What to do instead, written for whoever fixes the app. */
  fix: string;
  /** fanout / failing: the last such call's config, cut to 300 chars. */
  example?: string;
  /** failing: the last error. */
  error?: string;
}

export interface AppUsageTotals {
  calls: number;
  errors: number;
  bytes: number;
  ms: number;
}

/** `GET /apps/:name/usage`. */
export interface AppUsage {
  app: string;
  /** The oldest minute the report holds; absent before the first call. */
  since?: string;
  lastCallAt?: string;
  /** The last 60 minutes, and the last 24 hours. */
  hour: AppUsageTotals;
  day: AppUsageTotals;
  /** One entry per minute of the last hour, oldest first. */
  minutes: Array<{ at: string; calls: number; errors: number; bytes: number }>;
  /** The last 24 hours by step type, busiest first. */
  types: Array<AppUsageTotals & { type: string }>;
  /** The last 24 hours' warnings, every version, newest first. */
  warnings: AppWarning[];
}

/** What `app/get` carries: the report without the per-minute series. */
export type AppUsageBrief = Omit<AppUsage, "minutes">;

/** The thresholds, one place. A kit-built page polls a live query every
 *  2 s (30 identical calls a minute), so `repeat` starts well above it. */
export const APP_MONITOR_LIMITS = {
  fanout: { windowMs: 10_000, calls: 50, distinct: 25 },
  repeat: { windowMs: 60_000, calls: 120 },
  volume: { minute: 600, hour: 5_000 },
  bytes: { minute: 50 * 1024 * 1024 },
  failing: { windowMs: 60_000, calls: 20 },
  /** How long a warning or a minute's counts are reported. */
  keepMs: 24 * 60 * 60_000,
} as const;

/** The usage folder inside an app's folder. */
export const USAGE_DIR = ".usage";

/** The step a page reports a crash with. */
const CRASH_STEP = "app/report-error";
/** Different messages kept of one day's visitor crashes, and the characters
 *  kept of each: anyone can send one, so past this many only the count grows. */
export const VISITOR_CRASH_MESSAGES = 20;
export const VISITOR_CRASH_CHARS = 200;
/** The most text of one app's day that waits for a disk that refuses it. */
const WAITING_CHARS = 1_000_000;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** calls, errors, bytes, ms — a type's counts in a minute line. */
type Tuple = [number, number, number, number];

interface Minute {
  t: number;
  version: string;
  totals: AppUsageTotals;
  types: Map<string, AppUsageTotals>;
  /** Counted since the last write. */
  pending: Map<string, AppUsageTotals>;
  /** The same, of calls that are nobody's use. */
  pendingOther: Map<string, AppUsageTotals>;
}
/** A `use` line: what a day gained since the last one. */
interface UseLine {
  people?: string[];
  /** To members, to visitors. */
  opens?: [number, number];
  /** Visitors' crashes, and the messages not written yet that day. */
  crashes?: number;
  messages?: string[];
}
/** A day's use: what its file already names, and what it does not yet. */
interface DayUse {
  day: string;
  people: Set<string>;
  messages: Set<string>;
  pending: Required<UseLine>;
}
interface Burst {
  calls: number;
  configs: Set<string>;
  fired?: string;
}
interface Counted {
  calls: number;
  fired?: string;
}
interface Failing extends Counted {
  error: string;
}
interface Window<T> {
  t: number;
  keys: Map<string, T>;
}
interface Seen {
  kind: AppWarningKind;
  version: string;
  perViewer?: true;
  type?: string;
  window: AppWarning["window"];
  peak: number;
  distinct?: number;
  times: number;
  firstAt: number;
  lastAt: number;
  example?: string;
  error?: string;
}
/** A call in the log: AppLoggedCall with its start as a number, no `t`. */
type Logged = Omit<AppLoggedCall, "at" | "t"> & { at: number };
/** A warning as a line holds it: Seen with ISO times. */
type SeenLine = Omit<Seen, "firstAt" | "lastAt"> & { firstAt: string; lastAt: string };
/** A line of a day's file: a minute's counts (`use: false` when they are
 *  nobody's use), a warning, or the day's use. */
interface Line {
  at?: string;
  version?: string;
  types?: Record<string, Tuple>;
  warning?: SeenLine;
  use?: false | UseLine;
}
interface AppState {
  minutes: Minute[];
  byKey: Map<string, Minute>;
  lastCallAt?: number;
  tenSec: Window<Burst>;
  minute: Window<Counted | Failing> & { bytes: Map<string, Counted & { bytes: number }> };
  hour: Window<Counted>;
  warnings: Map<string, Seen>;
  /** Warnings to write at the next flush. */
  dirty: Set<string>;
  use: DayUse;
  /** The day before's messages, for `visitorErrors`. */
  before: Pick<DayUse, "day" | "messages">;
  /** Its last day was read back from its files. */
  loaded?: true;
  /** The UTC day this app's old files were last pruned on. */
  prunedOn?: string;
}

const noUse = (): Required<UseLine> => ({ people: [], opens: [0, 0], crashes: 0, messages: [] });
const blankUse = (day: string): DayUse => ({ day, people: new Set(), messages: new Set(), pending: noUse() });
const zero = (): AppUsageTotals => ({ calls: 0, errors: 0, bytes: 0, ms: 0 });
const add = (into: AppUsageTotals, c: AppUsageTotals) => {
  into.calls += c.calls;
  into.errors += c.errors;
  into.bytes += c.bytes;
  into.ms += c.ms;
};
const addType = (map: Map<string, AppUsageTotals>, type: string, c: AppUsageTotals) => {
  let into = map.get(type);
  if (!into) map.set(type, (into = zero()));
  add(into, c);
};
/** `s` cut to `n` chars and an ellipsis, as a string of its own. V8 keeps a
 *  slice of 13 chars or more as a view of the whole string, so an excerpt in
 *  the log held its whole config for the log's hour: 300 of a camera page's
 *  saves held 172 MB (2026-12-12). */
const cut = (s: string, n: number) => Buffer.from(s.length > n ? `${s.slice(0, n)}…` : s, "utf16le").toString("utf16le");
/** A string longer than this in a config is a file (a photo as base64, a
 *  data URL), never shown: the log and a warning's example show its size. */
const LONG_TEXT = 10_000;
/** A config as the log and a warning's example show it, each long string as
 *  its size (`"[586 KB]"`), in one pass. Each long string goes into `hash`
 *  whole, so "the same call, config and all" still tells two photos apart. */
const configText = (config: unknown, hash?: Hash): string => {
  try {
    const text = JSON.stringify(config ?? {}, (_key, v: unknown) => {
      if (typeof v !== "string" || v.length <= LONG_TEXT) return v;
      hash?.update(v);
      return `[${formatBytes(v.length)}]`;
    });
    return text ?? "{}";
  } catch {
    return String(config);
  }
};
/** What a visitor's page says went wrong, as it is kept: one short line. */
const crashMessage = (config: unknown): string => {
  const said = (config as { message?: unknown } | undefined)?.message;
  return typeof said === "string" ? cut(said.slice(0, VISITOR_CRASH_CHARS * 4).replace(/\p{Cc}+/gu, " ").trim(), VISITOR_CRASH_CHARS) : "";
};
const iso = (ms: number) => new Date(ms).toISOString();
/** The UTC day a moment falls on: the file it is written to. */
const dayOf = (ms: number) => iso(ms).slice(0, 10);
const warningKey = (w: Pick<Seen, "kind" | "version" | "type" | "window" | "perViewer">) => [w.kind, w.version, w.type ?? "", w.window, ...(w.perViewer ? ["viewer"] : [])].join("\0");

/** A size for a person: 1.2 MB, 340 KB, 12 B. */
export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** What a warning says and what to do — rendered from what was seen, so it
 *  is the same words in the UI, the route and the builder's `app/get`. */
function words(w: Seen): { message: string; fix: string } {
  const L = APP_MONITOR_LIMITS;
  switch (w.kind) {
    case "fanout":
      return {
        message: `${w.type} called ${w.peak} times in 10 s from one page, with ${w.distinct} different configs — a loop that makes one call per item`,
        fix: `Gather what the view needs in one call: a step or a workflow that returns it all (granted in app.yaml), instead of a ${w.type} per item.`,
      };
    case "repeat":
      return {
        message: `the same ${w.type} call, config and all, ${w.peak} times in a minute from one page (the limit is ${L.repeat.calls})`,
        fix: "Poll less often (the kit's live hooks refetch every 2 s), or share one query between components instead of one each.",
      };
    case "volume":
      if (w.perViewer) {
        const per = w.window === "1h" ? `an hour (the limit is ${L.volume.hour})` : `a minute (the limit is ${L.volume.minute})`;
        return {
          message: `one viewer made ${w.peak} worker calls in ${per}`,
          fix: "A worker's page holds one next { wait } at a time — the kit's useTask does — and reads a task's files once; look for a loop calling its package's worker steps.",
        };
      }
      return w.window === "1h"
        ? { message: `${w.peak} calls in an hour (the limit is ${L.volume.hour})`, fix: "See which step types are busiest: fetch less often, or gather a view's data in fewer calls." }
        : { message: `${w.peak} calls in a minute (the limit is ${L.volume.minute})`, fix: "See which step types are busiest: fetch less often, or gather a view's data in fewer calls." };
    case "bytes":
      return {
        message: `${formatBytes(w.peak)} of results in a minute (the limit is ${formatBytes(L.bytes.minute)})`,
        fix: "Ask for less — a limit, run/events' skip, one file rather than all — or have a step compute the summary the page shows.",
      };
    case "failing":
      return {
        message: `${w.type} failed ${w.peak} times in a minute${w.error ? `: ${cut(w.error, 200)}` : ""}`,
        fix: "A failing call is being retried in a loop: fix the call (a refusal names the grant it needs), or stop retrying it.",
      };
  }
}

export interface AppMonitor {
  record(call: AppCall): void;
  /** An app's page was served to someone. */
  opened(open: AppOpen): void;
  /** One UTC day (`YYYY-MM-DD`) of an app, summed off its file: null when
   *  nothing was written that day, or nothing is kept (no root). What was
   *  counted since the last write is in it only after a `flush()`. */
  day(app: string, day: string): Promise<AppDay | null>;
  /** The messages of the crashes visitors' pages reported, yesterday and
   *  today (UTC). A visitor wrote them: data, and for the app's owner and an
   *  admin alone (`AppsCapability.get`). */
  visitorErrors(app: string): string[];
  /** The whole report; an app never called has empty counts. */
  report(app: string): AppUsage;
  /** `report` without the per-minute series: what `app/get` carries. */
  brief(app: string): AppUsageBrief;
  /** The last day's warnings on one version: the UI's dot. */
  warningCount(app: string, version: string): number;
  /** One viewer's logged calls on an app (`viewer` absent: the calls made
   *  with none, an open strut's), the newest `limit` since `since`, oldest
   *  first. */
  calls(app: string, viewer: string | undefined, q?: { since?: string; limit?: number }): AppCallLog;
  /** Drop an app's counts, its files too (the app was deleted). */
  forget(app: string): void;
  /** Drop these viewers' logged calls on every app (a deleted load test's
   *  people, src/test-cleanup.ts). The calls dropped. */
  forgetViewers(viewers: readonly string[]): number;
  /** Write everything counted since the last write, and wait for it. */
  flush(): Promise<void>;
  /** Stop the timer and flush. */
  close(): Promise<void>;
}

export interface AppMonitorOptions {
  /** The apps root (`appsRoot(dataDir)`): where each app's `.usage/` goes.
   *  Absent, nothing is kept past the process. */
  root?: string;
  now?: () => number;
  /** How often counts are written; 0 = only on `flush()` / `close()`. */
  flushEveryMs?: number;
  /** How many days of files an app keeps. */
  keepDays?: number;
  /** A WORKER's step (`worker: true`): its calls count toward the volume
   *  rules per viewer, apart from the version's. */
  perViewer?: (type: string) => boolean;
  /** What stands for a member in the day's file: a member may not see who
   *  uses an app, and the file is on a disk a job's shell reads
   *  (`appUserTag`, src/auth.ts). Absent (a test's), the actor itself. */
  personTag?: (app: string, actor: string) => string;
}

export function createAppMonitor(opts: AppMonitorOptions = {}): AppMonitor {
  const now = opts.now ?? Date.now;
  const root = opts.root;
  const keepDays = opts.keepDays ?? 30;
  const apps = new Map<string, AppState>();
  const L = APP_MONITOR_LIMITS;
  const perViewer = (type: string) => opts.perViewer?.(type) ?? false;
  /** A minute's calls the version's volume counts: every type but a worker's. */
  const versionCalls = (m: Minute) => {
    let n = m.totals.calls;
    for (const [type, c] of m.types) if (perViewer(type)) n -= c.calls;
    return n;
  };

  // ── The files ──────────────────────────────────────────────────────────
  // Every write goes through one chain, in order; a failed write is one
  // warning per app and never a failed call.
  let chain: Promise<void> = Promise.resolve();
  const warned = new Set<string>();
  const usageDir = (app: string) => join(appDir(root!, app), USAGE_DIR);
  const enqueue = (app: string, job: () => Promise<void>) => {
    chain = chain.then(job).catch((err: unknown) => {
      if (warned.has(app)) return;
      warned.add(app);
      console.warn(`[apps] usage of ${app} could not be written: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  /** Delete the files older than `keepDays`, once a day per app. */
  const prune = (app: string, s: AppState, at: number) => {
    const today = dayOf(at);
    if (!root || s.prunedOn === today) return;
    s.prunedOn = today;
    const oldest = dayOf(at - keepDays * DAY);
    enqueue(app, async () => {
      const names = await readdir(usageDir(app)).catch(() => [] as string[]);
      for (const f of names) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < oldest) await unlink(join(usageDir(app), f)).catch(() => {});
    });
  };
  /** What each app's files do not hold yet, by day. Text leaves it only once
   *  it is on the disk, so a write that fails is made again with the next. */
  const waiting = new Map<string, Map<string, string>>();
  /** All of `text` or none of it: a disk that fills half way is cut back. */
  const append = async (file: string, text: string) => {
    const size = (await stat(file).catch(() => null))?.size ?? 0;
    try {
      await appendFile(file, text);
    } catch (err) {
      await truncate(file, size).catch(() => {});
      throw err;
    }
  };
  /** Append lines, each to the file of its own day, after what still waits. */
  const write = (app: string, lines: Array<{ at: number; line: unknown }>) => {
    if (!root || !(lines.length || waiting.get(app)?.size)) return;
    const days = waiting.get(app) ?? new Map<string, string>();
    waiting.set(app, days);
    for (const { at, line } of lines) {
      const held = days.get(dayOf(at)) ?? "";
      if (held.length < WAITING_CHARS) days.set(dayOf(at), `${held}${JSON.stringify(line)}\n`);
    }
    enqueue(app, async () => {
      await mkdir(usageDir(app), { recursive: true });
      for (const [day, text] of [...days]) {
        await append(join(usageDir(app), `${day}.jsonl`), text);
        // More may have come to wait meanwhile.
        const rest = days.get(day)!.slice(text.length);
        if (rest) days.set(day, rest);
        else days.delete(day);
      }
    });
  };
  const warningLine = (w: Seen): { at: number; line: { warning: SeenLine } } => ({
    at: w.lastAt,
    line: { warning: { ...w, firstAt: iso(w.firstAt), lastAt: iso(w.lastAt) } },
  });

  // ── An app's state, read back from its files on first touch ────────────
  const blank = (): AppState => ({
    minutes: [],
    byKey: new Map(),
    tenSec: { t: -1, keys: new Map() },
    minute: { t: -1, keys: new Map(), bytes: new Map() },
    hour: { t: -1, keys: new Map() },
    warnings: new Map(),
    dirty: new Set(),
    use: blankUse(""),
    before: blankUse(""),
  });

  const minuteOf = (s: AppState, t: number, version: string): Minute => {
    const key = `${t}\0${version}`;
    let m = s.byKey.get(key);
    if (!m) {
      m = { t, version, totals: zero(), types: new Map(), pending: new Map(), pendingOther: new Map() };
      s.byKey.set(key, m);
      s.minutes.push(m);
    }
    return m;
  };

  const load = (app: string, s: AppState, at: number) => {
    const since = at - L.keepMs;
    const use = useOn(app, s, at);
    s.before = blankUse(dayOf(at - DAY));
    for (const day of [dayOf(at - DAY), dayOf(at)]) {
      const file = join(usageDir(app), `${day}.jsonl`);
      if (!existsSync(file)) continue;
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      for (const raw of text.split("\n")) {
        if (!raw) continue;
        let line: Line;
        try {
          line = JSON.parse(raw);
        } catch {
          continue; // a line cut off by a crash
        }
        // Today's people and messages, so a restart names none of them again.
        if (typeof line.use === "object") {
          if (day === use.day) for (const p of line.use.people ?? []) use.people.add(p);
          for (const m of line.use.messages ?? []) (day === use.day ? use : s.before).messages.add(m);
          continue;
        }
        if (line.warning) {
          const w = line.warning;
          const seen: Seen = { ...w, firstAt: Date.parse(w.firstAt), lastAt: Date.parse(w.lastAt) };
          if (seen.lastAt > since) s.warnings.set(warningKey(seen), seen);
          continue;
        }
        const t = line.at ? Date.parse(line.at) : NaN;
        if (!(t > since) || !line.version || !line.types) continue;
        const m = minuteOf(s, t, line.version);
        for (const [type, tuple] of Object.entries(line.types)) {
          if (!Array.isArray(tuple)) continue;
          const [calls = 0, errors = 0, bytes = 0, ms = 0] = tuple;
          const c = { calls, errors, bytes, ms };
          add(m.totals, c);
          addType(m.types, type, c);
        }
        s.lastCallAt = Math.max(s.lastCallAt ?? 0, t);
      }
    }
    s.minutes.sort((a, b) => a.t - b.t);
    // The volume rules' windows go on from what the files hold.
    const minuteT = Math.floor(at / MINUTE) * MINUTE;
    const hourT = Math.floor(at / HOUR) * HOUR;
    s.minute.t = minuteT;
    s.hour.t = hourT;
    const firedSince = (key: string, from: number) => ((s.warnings.get(key)?.lastAt ?? -1) >= from ? key : undefined);
    for (const m of s.minutes) {
      if (m.t === minuteT) {
        const c = s.minute.bytes.get(m.version) ?? { calls: 0, bytes: 0 };
        c.calls += versionCalls(m);
        c.bytes += m.totals.bytes;
        const vol = firedSince(warningKey({ kind: "volume", version: m.version, window: "1m" }), minuteT);
        if (vol) c.fired = vol;
        s.minute.bytes.set(m.version, c);
        const bytes = firedSince(warningKey({ kind: "bytes", version: m.version, window: "1m" }), minuteT);
        if (bytes) s.minute.keys.set(`bytes\0${m.version}`, { calls: 0, fired: bytes });
      }
      if (m.t >= hourT) {
        const c = s.hour.keys.get(m.version) ?? { calls: 0 };
        c.calls += versionCalls(m);
        const vol = firedSince(warningKey({ kind: "volume", version: m.version, window: "1h" }), hourT);
        if (vol) c.fired = vol;
        s.hour.keys.set(m.version, c);
      }
    }
  };

  /** An app's state as it is in memory, its files not read: all a visitor's
   *  open needs. */
  const heldOf = (app: string): AppState => {
    let s = apps.get(app);
    if (!s) apps.set(app, (s = blank()));
    return s;
  };
  const stateOf = (app: string, at: number): AppState => {
    const s = heldOf(app);
    if (root && !s.loaded) {
      s.loaded = true;
      load(app, s, at);
      prune(app, s, at);
    }
    return s;
  };

  /** Drop what is older than the report window (the files keep it). */
  const age = (s: AppState, at: number) => {
    while (s.minutes.length && s.minutes[0]!.t <= at - L.keepMs && !s.minutes[0]!.pending.size && !s.minutes[0]!.pendingOther.size) {
      const m = s.minutes.shift()!;
      s.byKey.delete(`${m.t}\0${m.version}`);
    }
    for (const [k, w] of s.warnings) if (w.lastAt <= at - L.keepMs && !s.dirty.has(k)) s.warnings.delete(k);
  };

  /** A window's counts, reset when the window rolls over. */
  const roll = <T>(w: Window<T>, at: number, size: number) => {
    const t = Math.floor(at / size) * size;
    if (w.t !== t) {
      w.t = t;
      w.keys.clear();
      return true;
    }
    return false;
  };

  /** A warning seen in a window: the first sighting in the window counts a
   *  `time`, every one after only raises the peak. A new warning is written
   *  at once, and one that moved at the next flush: one line however many
   *  callers it caught. */
  const sight = (app: string, s: AppState, at: number, counter: { fired?: string }, w: Omit<Seen, "times" | "firstAt" | "lastAt">) => {
    const key = warningKey(w);
    const seen = s.warnings.get(key);
    if (!seen) {
      const first: Seen = { ...w, times: 1, firstAt: at, lastAt: at };
      s.warnings.set(key, first);
      write(app, [warningLine(first)]);
    } else {
      if (counter.fired !== key) seen.times += 1;
      seen.peak = Math.max(seen.peak, w.peak);
      if (w.distinct !== undefined) seen.distinct = Math.max(seen.distinct ?? 0, w.distinct);
      seen.lastAt = at;
      if (w.example !== undefined) seen.example = w.example;
      if (w.error !== undefined) seen.error = w.error;
      s.dirty.add(key);
    }
    counter.fired = key;
  };

  /** The day's use not written yet, as one line of that day's file. */
  const useLines = (u: DayUse): Array<{ at: number; line: unknown }> => {
    const { people, opens, crashes, messages } = u.pending;
    if (!people.length && !opens[0] && !opens[1] && !crashes) return [];
    u.pending = noUse();
    const use: UseLine = {
      ...(people.length ? { people } : {}),
      ...(opens[0] || opens[1] ? { opens } : {}),
      ...(crashes ? { crashes } : {}),
      ...(messages.length ? { messages } : {}),
    };
    return [{ at: Date.parse(u.day), line: { use } }];
  };

  /** The app's use on the day of `at`: a new day starts blank, once what
   *  the last one still held is written to its own file. */
  const useOn = (app: string, s: AppState, at: number): DayUse => {
    const day = dayOf(at);
    if (s.use.day !== day) {
      if (s.use.day) write(app, useLines(s.use));
      s.before = s.use;
      s.use = blankUse(day);
    }
    return s.use;
  };
  const usedBy = (u: DayUse, app: string, actor: string) => {
    const person = opts.personTag?.(app, actor) ?? actor;
    if (u.people.has(person)) return;
    u.people.add(person);
    u.pending.people.push(person);
  };

  const flushApp = (app: string, s: AppState) => {
    const lines: Array<{ at: number; line: unknown }> = [];
    const minuteLine = (m: Minute, pending: Map<string, AppUsageTotals>, more: { use?: false }) => {
      if (!pending.size) return;
      const types: Record<string, Tuple> = {};
      for (const [type, c] of pending) types[type] = [c.calls, c.errors, c.bytes, c.ms];
      lines.push({ at: m.t, line: { at: iso(m.t), version: m.version, types, ...more } });
      pending.clear();
    };
    for (const m of s.minutes) {
      minuteLine(m, m.pending, {});
      minuteLine(m, m.pendingOther, { use: false });
    }
    lines.push(...useLines(s.use));
    for (const key of s.dirty) {
      const w = s.warnings.get(key);
      if (w) lines.push(warningLine(w));
    }
    s.dirty.clear();
    write(app, lines);
  };

  const flush = async () => {
    for (const [app, s] of apps) flushApp(app, s);
    await chain;
  };

  // ── The log (`app/calls`) ──────────────────────────────────────────────
  // Per app, per viewer ("" for none), each list in the order its calls
  // ended; the viewers in the order they were last seen, so the one seen
  // least recently is dropped first.
  const C = APP_CALL_LOG;
  const logs = new Map<string, Map<string, Logged[]>>();
  const logCall = (call: AppCall, at: number, text: string) => {
    if (call.log === false) return;
    let viewers = logs.get(call.app);
    if (!viewers) logs.set(call.app, (viewers = new Map()));
    const who = call.viewer ?? "";
    const list = viewers.get(who) ?? [];
    viewers.delete(who);
    viewers.set(who, list);
    const config = call.config === undefined ? undefined : cut(text, C.configChars);
    list.push({
      at: at - call.ms,
      version: call.version,
      type: call.type,
      status: call.status,
      ms: call.ms,
      ...(call.doorMs !== undefined ? { doorMs: call.doorMs } : {}),
      bytes: call.bytes,
      ...(call.error ? { error: cut(call.error, C.errorChars) } : {}),
      ...(config && config !== "{}" ? { config } : {}),
    });
    while (list.length && (list.length > C.perViewer || list[0]!.at <= at - C.keepMs)) list.shift();
    // The viewer seen least recently goes past the cap, or once its last
    // call is an hour old: nothing would read it.
    const [oldest, theirs] = viewers.entries().next().value!;
    if (viewers.size > C.viewers || !theirs.length || theirs[theirs.length - 1]!.at <= at - C.keepMs) viewers.delete(oldest);
  };

  const flushEvery = opts.flushEveryMs ?? 15_000;
  const timer = root && flushEvery > 0 ? setInterval(() => void flush(), flushEvery) : undefined;
  timer?.unref?.();

  const day = async (app: string, day: string): Promise<AppDay | null> => {
    if (!root) return null;
    const text = await readFile(join(usageDir(app), `${day}.jsonl`), "utf8").catch(() => null);
    if (text === null) return null;
    const out: AppDay = { calls: 0, failed: 0, minutes: 0, people: [], opens: 0, visitorOpens: 0, crashes: 0, visitorCrashes: 0, visitorErrors: [] };
    const minutes = new Set<string>();
    const people = new Set<string>();
    let reported = 0;
    for (const raw of text.split("\n")) {
      if (!raw) continue;
      let line: Line;
      try {
        line = JSON.parse(raw);
      } catch {
        continue; // a line cut off by a crash
      }
      if (typeof line.use === "object") {
        for (const p of line.use.people ?? []) people.add(p);
        out.opens += line.use.opens?.[0] ?? 0;
        out.visitorOpens += line.use.opens?.[1] ?? 0;
        out.visitorCrashes += line.use.crashes ?? 0;
        out.visitorErrors.push(...(line.use.messages ?? []));
        continue;
      }
      if (line.use === false || !line.at || !line.types) continue;
      minutes.add(line.at);
      for (const [type, tuple] of Object.entries(line.types)) {
        if (!Array.isArray(tuple)) continue;
        const [calls = 0, failed = 0] = tuple;
        out.calls += calls;
        out.failed += failed;
        if (type === CRASH_STEP) reported += calls - failed;
      }
    }
    out.minutes = minutes.size;
    out.people = [...people].sort();
    // The door counted every report; the visitors' are on their own.
    out.crashes = Math.max(0, reported - out.visitorCrashes);
    return out;
  };

  const report = (app: string): AppUsage => {
    const at = now();
    const s = stateOf(app, at);
    age(s, at);
    const hour = zero();
    const day = zero();
    const byMinute = new Map<number, AppUsageTotals>();
    const types = new Map<string, AppUsageTotals>();
    const hourFrom = Math.floor(at / MINUTE) * MINUTE - 59 * MINUTE;
    for (const m of s.minutes) {
      if (m.t <= at - L.keepMs) continue;
      add(day, m.totals);
      for (const [type, c] of m.types) addType(types, type, c);
      if (m.t >= hourFrom) {
        add(hour, m.totals);
        const into = byMinute.get(m.t) ?? zero();
        add(into, m.totals);
        byMinute.set(m.t, into);
      }
    }
    const minutes: AppUsage["minutes"] = [];
    for (let t = hourFrom; t <= hourFrom + 59 * MINUTE; t += MINUTE) {
      const m = byMinute.get(t);
      minutes.push({ at: iso(t), calls: m?.calls ?? 0, errors: m?.errors ?? 0, bytes: m?.bytes ?? 0 });
    }
    const warnings = [...s.warnings.values()]
      .filter((w) => w.lastAt > at - L.keepMs)
      .sort((a, b) => b.lastAt - a.lastAt)
      .map((w): AppWarning => ({
        kind: w.kind,
        version: w.version,
        ...(w.perViewer ? { perViewer: true as const } : {}),
        ...(w.type ? { type: w.type } : {}),
        window: w.window,
        peak: w.peak,
        ...(w.distinct !== undefined ? { distinct: w.distinct } : {}),
        times: w.times,
        firstAt: iso(w.firstAt),
        lastAt: iso(w.lastAt),
        ...words(w),
        ...(w.example !== undefined ? { example: w.example } : {}),
        ...(w.error ? { error: w.error } : {}),
      }));
    const oldest = s.minutes.find((m) => m.t > at - L.keepMs);
    return {
      app,
      ...(oldest ? { since: iso(oldest.t) } : {}),
      ...(s.lastCallAt !== undefined ? { lastCallAt: iso(s.lastCallAt) } : {}),
      hour,
      day,
      minutes,
      types: [...types].map(([type, t]) => ({ type, ...t })).sort((a, b) => b.calls - a.calls || a.type.localeCompare(b.type)),
      warnings,
    };
  };

  return {
    record(call) {
      const at = now();
      // The config's text and its hash, once a call: the log's, the rules'.
      const sha = createHash("sha1");
      const text = configText(call.config, sha);
      const hash = sha.update(text).digest("base64url");
      logCall(call, at, text);
      const s = stateOf(call.app, at);
      s.lastCallAt = at;
      const failed = call.status !== "ok" ? 1 : 0;
      const totals: AppUsageTotals = { calls: 1, errors: failed, bytes: call.bytes, ms: call.ms };

      // The counts.
      const m = minuteOf(s, Math.floor(at / MINUTE) * MINUTE, call.version);
      add(m.totals, totals);
      addType(m.types, call.type, totals);
      addType(call.use === false ? m.pendingOther : m.pending, call.type, totals);
      age(s, at);
      prune(call.app, s, at);
      if (call.use !== false) {
        const use = useOn(call.app, s, at);
        if (call.from === "member" && call.viewer && call.did) usedBy(use, call.app, call.viewer);
        if (call.from === "visitor" && call.type === CRASH_STEP && !failed) {
          use.pending.crashes += 1;
          const said = crashMessage(call.config);
          if (said && !use.messages.has(said) && use.messages.size < VISITOR_CRASH_MESSAGES) {
            use.messages.add(said);
            use.pending.messages.push(said);
          }
        }
      }

      // The rules.
      const v = call.version;
      const caller = [v, call.viewer ?? "", call.type].join("\0");
      // Nothing a visitor sent is shown in a warning: not its config, nor a
      // refusal, which repeats the name it asked for.
      const visitor = call.from === "visitor";
      const example = visitor ? {} : { example: cut(text, 300) };

      roll(s.tenSec, at, L.fanout.windowMs);
      let burst = s.tenSec.keys.get(caller);
      if (!burst) s.tenSec.keys.set(caller, (burst = { calls: 0, configs: new Set() }));
      burst.calls += 1;
      if (burst.configs.size < L.fanout.distinct * 40) burst.configs.add(hash);
      if (burst.calls >= L.fanout.calls && burst.configs.size >= L.fanout.distinct) {
        sight(call.app, s, at, burst, { kind: "fanout", version: v, type: call.type, window: "10s", peak: burst.calls, distinct: burst.configs.size, ...example });
      }

      if (roll(s.minute, at, MINUTE)) s.minute.bytes.clear();
      const same = `same\0${caller}\0${hash}`;
      const repeat = s.minute.keys.get(same) ?? { calls: 0 };
      s.minute.keys.set(same, repeat);
      repeat.calls += 1;
      if (repeat.calls >= L.repeat.calls) sight(call.app, s, at, repeat, { kind: "repeat", version: v, type: call.type, window: "1m", peak: repeat.calls });

      if (failed) {
        const key = `fail\0${caller}`;
        const f = (s.minute.keys.get(key) as Failing | undefined) ?? { calls: 0, error: "" };
        s.minute.keys.set(key, f);
        f.calls += 1;
        f.error = visitor ? "" : (call.error ?? "");
        if (f.calls >= L.failing.calls) {
          sight(call.app, s, at, f, { kind: "failing", version: v, type: call.type, window: "1m", peak: f.calls, ...example, ...(f.error ? { error: cut(f.error, 500) } : {}) });
        }
      }

      const perMinute = s.minute.bytes.get(v) ?? { calls: 0, bytes: 0 };
      s.minute.bytes.set(v, perMinute);
      perMinute.bytes += call.bytes;
      // A worker's step: its own counter per viewer (the files keep no
      // viewer, so a restart starts these at nought).
      const worker = perViewer(call.type);
      const viewerKey = `viewer\0${v}\0${call.viewer ?? ""}`;
      if (worker) {
        const mine = (s.minute.keys.get(viewerKey) as Counted | undefined) ?? { calls: 0 };
        s.minute.keys.set(viewerKey, mine);
        mine.calls += 1;
        if (mine.calls >= L.volume.minute) sight(call.app, s, at, mine, { kind: "volume", version: v, perViewer: true, window: "1m", peak: mine.calls });
      } else {
        perMinute.calls += 1;
        if (perMinute.calls >= L.volume.minute) sight(call.app, s, at, perMinute, { kind: "volume", version: v, window: "1m", peak: perMinute.calls });
      }
      // Bytes: a counter of its own, so its first sighting in the window is
      // counted apart from the volume rule's.
      const bytesKey = `bytes\0${v}`;
      const b = (s.minute.keys.get(bytesKey) as Counted | undefined) ?? { calls: 0 };
      s.minute.keys.set(bytesKey, b);
      if (perMinute.bytes >= L.bytes.minute) sight(call.app, s, at, b, { kind: "bytes", version: v, window: "1m", peak: perMinute.bytes });

      roll(s.hour, at, HOUR);
      const hourKey = worker ? viewerKey : v;
      const perHour = s.hour.keys.get(hourKey) ?? { calls: 0 };
      s.hour.keys.set(hourKey, perHour);
      perHour.calls += 1;
      if (perHour.calls >= L.volume.hour) sight(call.app, s, at, perHour, { kind: "volume", version: v, ...(worker ? { perViewer: true as const } : {}), window: "1h", peak: perHour.calls });
    },

    opened({ app, from, viewer }) {
      const at = now();
      // Anyone opens a public page, and its files may be large: not read here.
      const s = from === "visitor" ? heldOf(app) : stateOf(app, at);
      prune(app, s, at);
      const use = useOn(app, s, at);
      use.pending.opens[from === "member" ? 0 : 1] += 1;
      if (from === "member" && viewer) usedBy(use, app, viewer);
    },

    day,

    visitorErrors(app) {
      const at = now();
      const s = stateOf(app, at);
      const today = useOn(app, s, at).messages;
      return [...new Set([...(s.before.day === dayOf(at - DAY) ? s.before.messages : []), ...today])];
    },

    report,

    brief(app) {
      const { minutes: _minutes, ...rest } = report(app);
      return rest;
    },

    warningCount(app, version) {
      const at = now();
      const s = stateOf(app, at);
      let n = 0;
      for (const w of s.warnings.values()) if (w.version === version && w.lastAt > at - L.keepMs) n += 1;
      return n;
    },

    calls(app, viewer, q = {}) {
      const list = logs.get(app)?.get(viewer ?? "") ?? [];
      const since = q.since ? Date.parse(q.since) : NaN;
      const from = Math.max(now() - C.keepMs, Number.isNaN(since) ? -Infinity : since);
      const window = list.filter((c) => c.at >= from).sort((a, b) => a.at - b.at);
      const shown = window.slice(-Math.max(1, Math.min(q.limit ?? C.limit, C.perViewer)));
      const first = shown[0]?.at ?? 0;
      return {
        app,
        calls: shown.map(({ at, ...c }) => ({ at: iso(at), t: at - first, ...c })),
        ...(window.length > shown.length ? { more: window.length - shown.length } : {}),
      };
    },

    forgetViewers(viewers) {
      let n = 0;
      for (const byViewer of logs.values()) {
        for (const v of viewers) {
          n += byViewer.get(v)?.length ?? 0;
          byViewer.delete(v);
        }
      }
      return n;
    },

    forget(app) {
      logs.delete(app);
      apps.delete(app);
      waiting.delete(app);
      if (root) enqueue(app, () => rm(usageDir(app), { recursive: true, force: true }));
    },

    flush,

    async close() {
      if (timer) clearInterval(timer);
      await flush();
    },
  };
}
