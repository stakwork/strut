// A job's card, its pure parts — tested by src/apps/jamie.test.ts: how a
// turn ended in a pill, the live strip's tally and its newest picture
// (Hive's `JobLiveStrip`), a claim's pill and its open slot (Hive's claims
// viewer), and a captcha's manifest, taps and answer (strut's
// src/browser/captcha.ts, the job's `[captcha-answer]` turn).

import { parseWalkthrough, type WalkthroughFrame } from "@strut/kit/folds";
import { appLink, servedFile } from "./artifacts";
import { inFlight } from "./chat";
import type { JobHold, JobView, LastVerify, LedgerClaim, TokenUsage } from "./types";

export type Tone = "running" | "ok" | "attention" | "failed" | "muted" | "merged";

export interface Look {
  label: string;
  tone: Tone;
}

/** How a job's turn ended, as its pill says it. */
export function jobLook(status: string | undefined, ask?: unknown): Look {
  switch (status) {
    case "running":
    case "paused":
    case "pending":
      return { label: status === "paused" ? "Paused" : "Running", tone: "running" };
    case "cancelling":
      return { label: "Stopping", tone: "running" };
    case "success":
      return ask ? { label: "Needs an answer", tone: "attention" } : { label: "Done", tone: "ok" };
    case "error":
      return { label: "Failed", tone: "failed" };
    case "cancelled":
      return { label: "Stopped", tone: "muted" };
    case "stale":
      return { label: "Lost", tone: "muted" };
    default:
      return { label: "Ended", tone: "muted" };
  }
}

/** Whether the Stop action shows on a job card: the run is in flight, its
 *  workflow is known (for `run/cancel`), and the thread is not read-only. */
export function canStopJob(status: string | undefined, workflow: string | undefined, readOnly: boolean): boolean {
  return !readOnly && !!workflow && inFlight(status);
}

/** Whether a card follows its job live (`job/updates`' long-poll, `job/get`
 *  every few seconds): only once its run is read and still going. A card
 *  whose run is not read yet shows as running but waits: a long thread
 *  mounts one card per turn, and each following at once held a connection
 *  for 25 s, so the page's other reads (another chat) queued until they
 *  timed out. */
export function followsLive(run: { status?: string } | undefined): boolean {
  return run !== undefined && inFlight(run.status);
}

/** Whether a job currently holds a live turn or workdir lock (`job/get`). */
export function isJobRunning(view: Pick<JobView, "busy" | "runs"> | null | undefined): boolean {
  if (!view) return false;
  return Boolean(view.busy) || !!view.runs?.some((r) => inFlight(r.status));
}

/**
 * The workflow a job's run is, for `run/get`: the turn's word for it, else
 * the job's record — the run's own line in `job/get`, else the job's newest
 * turn — and `job` only when the job is not on file (`view` null). A turn
 * saved before job/continue returned the workflow names none, and a
 * builder job's run read as `job` is "Run not found". Undefined while the
 * record is read.
 */
export function jobRunWorkflow(runId: string, given: string | undefined, view: Pick<JobView, "runs" | "workflow"> | null | undefined): string | undefined {
  if (given) return given;
  if (view === undefined) return undefined;
  return view?.runs.find((r) => r.runId === runId)?.workflow ?? view?.workflow ?? "job";
}

/** The server a job's run built on when it is another one (builder.yaml's
 *  `remote`): the launch's `input.peer`, which `run/get` carries from the
 *  run's first event, else the reply's `output.peer`. */
export function runPeer(run: { input?: unknown; output?: unknown } | undefined): string | undefined {
  for (const part of [run?.input, run?.output]) {
    const peer = part && typeof part === "object" ? (part as { peer?: unknown }).peer : undefined;
    if (typeof peer === "string" && peer.trim()) return peer.trim();
  }
  return undefined;
}

/** The word beside a job card's title: `build` for a build, and the server
 *  it ran on when it is another one, `@<peer>` as the wake line says it. */
export function jobTag(workflow: string | undefined, peer: string | undefined): string | undefined {
  const words = [workflow === "builder" ? "build" : "", peer ? `on @${peer}` : ""].filter(Boolean);
  return words.length ? words.join(" ") : undefined;
}

/** One job update as `job/updates` returns it (the kit's `JobUpdate`). */
export interface LiveUpdate {
  kind: string;
  at: string;
  runId?: string;
  url?: string;
  id?: string;
  title?: string;
  state?: string;
  /** Small and kind-specific: a status's checklist is `detail.items`. */
  detail?: Record<string, unknown>;
}

/** One step of a turn's checklist (`job/status`'s `items`). */
export interface LiveItem {
  text: string;
  state: "todo" | "doing" | "done";
  /** Carried over from an earlier turn of the job (job/status.ts `planUpdate`). */
  earlier?: boolean;
}

/** A status update's checklist, what is whole of it; none when it has none. */
function checklist(u: LiveUpdate): LiveItem[] {
  const items = u.detail?.["items"];
  if (!Array.isArray(items)) return [];
  return items.flatMap((i): LiveItem[] => {
    const { text, state, earlier } = (i ?? {}) as { text?: unknown; state?: unknown; earlier?: unknown };
    return typeof text === "string" && text && (state === "todo" || state === "doing" || state === "done") ? [{ text, state, ...(earlier === true ? { earlier } : {}) }] : [];
  });
}

/** A turn's checklist as its card shows it once the turn ended (`status`,
 *  its run's): done, every step, when it succeeded; the step under way
 *  stopped (to do again) when it failed or was stopped. As strut settles
 *  it when the run ends (src/jobs.ts `settleJobChecklist`), for a turn
 *  that ended before strut did, or whose settled list the card missed.
 *  Unchanged while the turn runs or waits. */
export function settledChecklist(items: readonly LiveItem[], status: string | undefined): readonly LiveItem[] {
  if (status === "success") return items.map((i) => (i.state === "done" ? i : { ...i, state: "done" }));
  if (status === "error" || status === "cancelled" || status === "stale") return items.map((i) => (i.state === "doing" ? { ...i, state: "todo" } : i));
  return items;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const VERDICTS: Array<[state: string, word: string]> = [
  ["supported", "supported"],
  ["refuted", "refuted"],
  ["planned", "waiting on a look"],
];

/** Is `u` from a run the turn `runId` started — a workflow it ran under
 *  the job (`journeys`, `browser-explore`), or a check one of those ran (a
 *  journey's play)? Each reports as its own run. Run ids are millisecond
 *  timestamps: one from the turn's start until the job's next turn
 *  (`until`) is the turn's. */
function launchedBy(u: LiveUpdate, runId: string, until?: string): boolean {
  const id = Number(u.runId);
  return Number.isFinite(id) && id >= Number(runId) && (until === undefined || id < Number(until));
}

/** What the live strip says under a running job: its own line of what it
 *  is doing and its checklist (`status`, the newest, and its `items`), and
 *  how many of each other thing — recordings, shots, what it holds, the
 *  checks' verdicts — never a list of them. `app`: the newest live page a
 *  run put on the card to watch it by (`kind: "app"`, a scale run's wall). Only updates of the run in
 *  flight (`runId`) when it is known: its line and checklist its own, the
 *  other things its own or of the runs it started (`launchedBy`, before
 *  `until`, the job's next turn), so a journey's frames show while the
 *  `journeys` run it started plays them. `holds` (`job/get`'s) name what it
 *  holds: "pod held: <workspace>". */
export function liveStrip(
  updates: readonly LiveUpdate[],
  runId?: string,
  holds?: readonly JobHold[],
  until?: string,
): { status?: string; items: LiveItem[]; tally: string[]; shot?: LiveUpdate; app?: LiveApp } {
  const own = runId ? updates.filter((u) => !u.runId || u.runId === runId) : updates;
  const mine = runId ? updates.filter((u) => !u.runId || u.runId === runId || (u.kind !== "status" && launchedBy(u, runId, until))) : updates;
  let status: string | undefined;
  let items: LiveItem[] = [];
  for (let i = own.length - 1; i >= 0; i--) {
    if (own[i]!.kind === "status" && own[i]!.title) {
      status = own[i]!.title;
      items = checklist(own[i]!);
      break;
    }
  }
  const things = mine.filter((u) => u.kind !== "status" && u.kind !== "graph" && u.kind !== "verify" && u.kind !== "proposal" && u.kind !== "usage");
  const tally: string[] = [];
  const recordings = things.filter((u) => u.kind === "walkthrough");
  if (recordings.length) {
    const stopped = recordings.filter((u) => u.state === "stopped").length;
    tally.push(`${plural(recordings.length, "recording")}${stopped ? `, ${stopped} stopped` : ""}`);
  }
  const shots = things.filter((u) => u.kind === "image").length;
  if (shots) tally.push(plural(shots, "shot"));
  // What it holds: each thing (kind and id) once, as its newest update left
  // it — a hold rewritten with its link is the same pod, a released one none.
  const latest = new Map<string, LiveUpdate>();
  for (const u of things) if (u.state === "held" || u.state === "released") latest.set(`${u.kind}\u0000${u.id ?? ""}`, u);
  const held = [...latest.values()].filter((u) => u.state === "held");
  for (const kind of new Set(held.map((u) => u.kind))) {
    const ones = held.filter((u) => u.kind === kind);
    const notes = ones.flatMap((u) => holdNote(holds?.find((h) => h.kind === kind && h.id === u.id)) ?? []);
    tally.push(`${ones.length === 1 ? kind : plural(ones.length, kind)} held${notes.length ? `: ${notes.join(", ")}` : ""}`);
  }
  const evidence = things.filter((u) => u.kind === "evidence");
  if (evidence.length) {
    const words = VERDICTS.map(([state, word]) => [evidence.filter((u) => u.state === state).length, word] as const)
      .filter(([n]) => n > 0)
      .map(([n, word]) => `${n} ${word}`);
    tally.push(`${plural(evidence.length, "check")}${words.length ? `: ${words.join(", ")}` : ""}`);
  }
  // The newest picture it took (the store keeps the newest last).
  const visuals = things.filter((u) => (u.kind === "image" || u.kind === "walkthrough") && u.url);
  const shot = visuals[visuals.length - 1];
  const apps = things.flatMap((u) => liveApp(u) ?? []);
  const app = apps[apps.length - 1];
  return { ...(status ? { status } : {}), items, tally, ...(shot ? { shot } : {}), ...(app ? { app } : {}) };
}

/** A live page on the card: its title and where a click opens it. */
export interface LiveApp {
  title: string;
  href: string;
}

/** An `app` update as the card's link (`detail: { app, input? }`): the app
 *  by name, with its input as the page's (`appLink`). None for another kind,
 *  or one with no app. */
export function liveApp(u: LiveUpdate): LiveApp | null {
  const app = u.kind === "app" ? u.detail?.["app"] : undefined;
  if (typeof app !== "string" || !app) return null;
  const raw = u.detail?.["input"];
  const input: Record<string, string> = {};
  if (raw && typeof raw === "object") for (const [k, v] of Object.entries(raw)) if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") input[k] = String(v);
  return { title: u.title || app, href: appLink(app, input) };
}

/** The live strip's tile for `liveStrip`'s `shot`, from the job's own
 *  files only. A shot is its own picture. A recording's picture is its
 *  newest frame, named in its manifest (`manifest`, read again at each of
 *  its updates, since it grows frame by frame), with that frame's caption,
 *  journey step and whether it stopped there (`frame`, drawn under it as the
 *  player draws it). `open` is what a click opens beside the chat: the shot,
 *  or the recording to scrub. Paths are relative to the job's directory, as
 *  `run/files` reads them. */
export function livePicture(
  shot: LiveUpdate,
  job: string,
  manifest?: string | null,
): { open: string; manifest?: string; picture?: string; frame?: Pick<WalkthroughFrame, "caption" | "step" | "failed"> } | null {
  const url = (shot.url ?? "").split(/[?#]/, 1)[0]!;
  const served = servedFile(url);
  if (!served || !("job" in served) || served.job !== job) return null;
  if (shot.kind !== "walkthrough") return { open: url, picture: served.rel };
  const frames = manifest ? (parseWalkthrough(manifest, url)?.frames ?? []) : [];
  const frame = frames[frames.length - 1];
  const at = frame ? servedFile(frame.path) : null;
  return {
    open: url,
    manifest: served.rel,
    ...(at && "job" in at && at.job === job ? { picture: at.rel } : {}),
    ...(frame ? { frame: { caption: frame.caption, ...(frame.step ? { step: frame.step } : {}), ...(frame.failed ? { failed: frame.failed } : {}) } } : {}),
  };
}

/** How a check did on the latest pass, in words. */
export function checkWords(v: LastVerify | undefined): string | null {
  if (!v) return null;
  if ("ran" in v) return "ran";
  if ("pending" in v) return "running";
  if ("planned" in v) return "waiting on a person";
  switch (v.skipped) {
    case "superseded":
      return "superseded — a newer turn";
    case "cannot-launch":
      return v.reason ? `couldn't run: ${v.reason}` : "couldn't run";
    case "budget":
      return "skipped: over the verify budget";
    case "policy":
      return "not due";
    default:
      return v.reason ? `skipped (${v.skipped}): ${v.reason}` : `skipped (${v.skipped})`;
  }
}

/** What is wrong first: refuted, then never verified, then the rest. */
export function sortClaims(claims: readonly LedgerClaim[]): LedgerClaim[] {
  const rank = (c: LedgerClaim) => ({ refuted: 0, unknown: 1, stale: 2, supported: 3 })[c.status];
  return [...claims].sort((a, b) => rank(a) - rank(b));
}

// ── captchas ───────────────────────────────────────────────────────────────

export interface CaptchaManifest {
  image: string;
  instruction?: string;
  site: string;
  mode: "tap" | "text" | "either";
  round: number;
  maxRounds: number;
  grid?: { rows: number; cols: number };
  askedAt?: string;
  expiresAt?: string;
  state: "waiting" | "sent" | "solved" | "failed" | "expired";
}

/** A captcha round's manifest (src/browser/captcha.ts), or null when it is not one. */
export function parseCaptcha(text: string | undefined): CaptchaManifest | null {
  if (!text) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw["image"] !== "string" || typeof raw["site"] !== "string" || typeof raw["round"] !== "number") return null;
  const mode = raw["mode"] === "tap" || raw["mode"] === "text" ? raw["mode"] : "either";
  const states = ["waiting", "sent", "solved", "failed", "expired"] as const;
  const state = states.find((s) => s === raw["state"]) ?? "waiting";
  const g = raw["grid"] as { rows?: unknown; cols?: unknown } | undefined;
  const grid = g && typeof g.rows === "number" && typeof g.cols === "number" && g.rows > 0 && g.cols > 0 ? { rows: g.rows, cols: g.cols } : undefined;
  return {
    image: raw["image"],
    ...(typeof raw["instruction"] === "string" ? { instruction: raw["instruction"] } : {}),
    site: raw["site"],
    mode,
    round: raw["round"],
    maxRounds: typeof raw["maxRounds"] === "number" ? raw["maxRounds"] : 5,
    ...(grid ? { grid } : {}),
    ...(typeof raw["askedAt"] === "string" ? { askedAt: raw["askedAt"] } : {}),
    ...(typeof raw["expiresAt"] === "string" ? { expiresAt: raw["expiresAt"] } : {}),
    state,
  };
}

export interface Tap {
  nx: number;
  ny: number;
}

/** A pointer at (x, y) on an image's box, as fractions of it. */
export function tapAt(x: number, y: number, box: { left: number; top: number; width: number; height: number }): Tap {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return { nx: clamp((x - box.left) / box.width), ny: clamp((y - box.top) / box.height), };
}

/** A grid's cell under a tap. */
export const cellOf = (t: Tap, grid: { rows: number; cols: number }) => ({
  row: Math.min(grid.rows - 1, Math.floor(t.ny * grid.rows)),
  col: Math.min(grid.cols - 1, Math.floor(t.nx * grid.cols)),
});

/** A tap on a grid toggles its cell, kept as the cell's centre. */
export function toggleCell(taps: readonly Tap[], t: Tap, grid: { rows: number; cols: number }): Tap[] {
  const { row, col } = cellOf(t, grid);
  const centre = { nx: (col + 0.5) / grid.cols, ny: (row + 0.5) / grid.rows };
  const at = taps.findIndex((x) => { const c = cellOf(x, grid); return c.row === row && c.col === col; });
  return at >= 0 ? taps.filter((_, i) => i !== at) : [...taps, centre];
}

export type CaptchaAnswer = { round: number; site: string } & ({ taps: Tap[] } | { text: string } | { skip: true });

/** The job's next turn: `[captcha-answer] {…}` on its first line (the job
 *  runs browser-captcha with it, job.yaml). */
export function captchaPrompt(answer: CaptchaAnswer): string {
  return `[captcha-answer] ${JSON.stringify(answer)}`;
}

/** Milliseconds left before a round expires (null with no clock). */
export function msLeft(expiresAt: string | undefined, now: number): number | null {
  if (!expiresAt) return null;
  const t = Date.parse(expiresAt);
  return Number.isNaN(t) ? null : t - now;
}

// ── A secret the build asks for (plans/member-rights.md) ─────────────────
// The builder's reply names a secret it needs in `ask.secret`; Jamie shows a
// password box under the question, stores what the person types with
// `secret/add` (fill a blank, never overwrite), and sends the job its next
// turn naming the secret — never the value.

const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Format a job's ask for `<Markdown />` with an inline "Asks:" prefix,
 *  or on its own paragraph when the ask starts with a block token. */
export function askMarkdown(ask: string): string {
  const trimmed = ask.trimStart();
  return /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|```)/.test(trimmed) ? `**Asks:**\n\n${trimmed}` : `**Asks:** ${trimmed}`;
}

/** The secret a job's question asks the person for: its NAME, or null. */
export function askedSecret(ask: unknown): string | null {
  const name = ask && typeof ask === "object" ? (ask as { secret?: unknown }).secret : undefined;
  return typeof name === "string" && SECRET_NAME.test(name.trim()) ? name.trim() : null;
}

/** The job's next turn once the secret is stored — or found already set
 *  here (`secret/add` refuses to overwrite one). */
export function secretPrompt(name: string, already = false): string {
  return already ? `[secret] ${name} is already set here` : `[secret] ${name} stored`;
}

/** How many lines a pasted secret has when it has more than one (a cookies
 *  file, a key, JSON), which the one-line box would run together; else 0. A
 *  copy that ends in a newline, as from a terminal, is still one line. */
export function pastedLines(text: string): number {
  const lines = text.trim().split(/\r\n|\r|\n/);
  return lines.length > 1 ? lines.length : 0;
}

/** Did `secret/add` refuse because the name already has a value? */
export function secretAlreadySet(message: string): boolean {
  return /\bsecret_set:/.test(message);
}

/** Has the job taken a turn since `runId` — the question answered? Run ids
 *  are millisecond timestamps. */
export function answeredSince(runs: Array<{ runId: string; parentRunId?: string }> | undefined, runId: string): boolean {
  return !!runs?.some((r) => !r.parentRunId && r.runId !== runId && Number(r.runId) > Number(runId));
}

// ── Token counts on a job card ───────────────────────────────────────────

const nonNeg = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** Extract a `TokenUsage` from a run summary's `totals.usage`, a settled
 *  turn's `details.usage`, or a live `usage` update's `detail`. Undefined
 *  when nothing was spent. */
export function parseUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const u = raw as Record<string, unknown>;
  const inputTokens = nonNeg(u["inputTokens"]);
  const cacheReadTokens = nonNeg(u["cacheReadTokens"]);
  const cacheWriteTokens = nonNeg(u["cacheWriteTokens"]);
  const outputTokens = nonNeg(u["outputTokens"]);
  const sum = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  const totalTokens = nonNeg(u["totalTokens"]) || sum;
  return sum > 0 || totalTokens > 0 ? { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, totalTokens } : undefined;
}

/** Live token usage for a turn while it runs: sums the latest `usage` update
 *  per agent step id for `runId` (and child runs launched by it before
 *  `until`). Undefined until at least one model step finishes. */
export function liveUsage(updates: readonly LiveUpdate[], runId?: string, until?: string): TokenUsage | undefined {
  const mine = runId ? updates.filter((u) => u.kind === "usage" && (!u.runId || u.runId === runId || launchedBy(u, runId, until))) : updates.filter((u) => u.kind === "usage");
  if (!mine.length) return undefined;
  const latest = new Map<string, TokenUsage>();
  for (const u of mine) {
    const parsed = parseUsage(u.detail);
    if (parsed) latest.set(u.id ?? u.runId ?? "", parsed);
  }
  if (!latest.size) return undefined;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  for (const u of latest.values()) {
    inputTokens += u.inputTokens;
    cacheReadTokens += u.cacheReadTokens;
    cacheWriteTokens += u.cacheWriteTokens;
    outputTokens += u.outputTokens;
    totalTokens += u.totalTokens;
  }
  return totalTokens > 0 ? { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, totalTokens } : undefined;
}

/** The token usage to display on a job card: settled run totals first, then
 *  settled `details.usage`, falling back to live `usage` updates while
 *  in flight. */
export function jobUsage(opts: {
  runTotals?: unknown;
  detailsUsage?: TokenUsage;
  updates?: readonly LiveUpdate[];
  runId?: string;
  until?: string;
}): TokenUsage | undefined {
  return parseUsage(opts.runTotals) ?? parseUsage(opts.detailsUsage) ?? (opts.updates ? liveUsage(opts.updates, opts.runId, opts.until) : undefined);
}

/** Compact human-readable token count: "450", "12.3k", "1.4M". */
export function formatTokenCount(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

/** Input, cache (read + write), and output strings for a job card, plus an
 *  exact comma-formatted hover title. */
export function tokenBreakdown(u: TokenUsage): { input: string; cache: string; output: string; title: string } {
  const cacheTotal = u.cacheReadTokens + u.cacheWriteTokens;
  const exact = (n: number) => Math.round(n).toLocaleString("en-US");
  const cacheDetail =
    cacheTotal > 0 ? `${exact(cacheTotal)} (${exact(u.cacheReadTokens)} read, ${exact(u.cacheWriteTokens)} write)` : "0";
  return {
    input: formatTokenCount(u.inputTokens),
    cache: formatTokenCount(cacheTotal),
    output: formatTokenCount(u.outputTokens),
    title: `Input: ${exact(u.inputTokens)} · Cache: ${cacheDetail} · Output: ${exact(u.outputTokens)}`,
  };
}

/** The turn a job's card shows: its own run, or, on the job's newest card
 *  in the thread (`follows`), the job's newest turn once the job took one
 *  after it — a Go on its Requirements card, an answer to its question, any
 *  job/continue — so its pill says what the job is doing now, not what it
 *  asked before. `runs` are `job/get`'s, newest first. */
export function cardTurn(
  own: { workflow?: string; runId: string },
  runs: ReadonlyArray<{ workflow: string; runId: string; parentRunId?: string }> | undefined,
  follows: boolean,
): { workflow?: string; runId: string } {
  const newest = follows ? runs?.find((r) => !r.parentRunId) : undefined;
  return newest && Number(newest.runId) > Number(own.runId) ? { workflow: newest.workflow, runId: newest.runId } : own;
}

/** The job's next turn after `runId` (`job/get`'s `runs`), if it took one:
 *  where what `runId` started ends (`liveStrip`'s `until`). */
export function nextTurn(runs: ReadonlyArray<{ runId: string; parentRunId?: string }> | undefined, runId: string): string | undefined {
  let next: string | undefined;
  for (const r of runs ?? []) if (!r.parentRunId && Number(r.runId) > Number(runId) && (next === undefined || Number(r.runId) < Number(next))) next = r.runId;
  return next;
}

/** Has the job taken a turn since it delivered the artifact at `url` (using
 *  `view.artifacts`'s own `runId` when present, else `fallbackRunId`)? */
export function artifactAnswered(
  view: Pick<JobView, "runs" | "artifacts"> | undefined,
  url: string | undefined,
  fallbackRunId: string | undefined,
): boolean {
  const path = url?.split(/[?#]/, 1)[0];
  const delivered =
    (path ? view?.artifacts?.find((a) => a.url?.split(/[?#]/, 1)[0] === path && a.runId)?.runId : undefined) ??
    fallbackRunId;
  return !!delivered && answeredSince(view?.runs, delivered);
}

// ── What the job holds (plans/job-claims.md §3) ──────────────────────────
// `job/get`'s `holds`: what the job keeps alive beyond a run, as the tool
// that claimed it wrote it — a pod, with its workspace's name in `note`, its
// app's address in `url` (the 12-hour link the pods package keeps on the
// hold once the agent asks for one) and its other frontends in `links`
// (`{ admin }`). One row on the card for each, from the job's state rather
// than the agent's reply, with a button for each address: beside the chat
// (the host's panel, which reads the address from the job's `urls`) or in a
// tab. The row goes when the hold does.

export interface HoldLink {
  /** The address's name: the hold's kind for its own (`pod`), else the link's (`admin`). */
  kind: string;
  /** "Open app", "Open admin": a named one by its name, never the bare name
   *  (which reads as a right: "admin" over the pod). */
  label: string;
  /** What a named one is, for its tooltip: "Another app in this pod: admin · <host>". */
  hint?: string;
  /** The address itself, for a tab. */
  url: string;
  /** What opens it beside the chat: the strut link naming the job and the
   *  address's name, never the address — or the address itself, where the
   *  job's `urls` name another hold's under that name (a second pod). */
  beside: string;
}

export interface HoldView {
  id: string;
  kind: string;
  /** What it is for, in the tool's words: a pod's workspace. */
  note?: string;
  /** The Concept page about it, when there may be one: `<workspace> workspace`. */
  page?: string;
  since?: string;
  /** Its own address first, then its named ones. None yet: starting. */
  links: HoldLink[];
}

/** The link that opens a job's hold beside the app (the host's side panel). */
export const holdLink = (job: string, kind: string) => `?job=${encodeURIComponent(job)}&hold=${encodeURIComponent(kind)}`;

const web = (url: unknown): url is string => typeof url === "string" && /^https?:\/\//i.test(url);

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** A hold's note, trimmed; none when it has none. */
export function holdNote(hold: Pick<JobHold, "note"> | undefined): string | undefined {
  const note = hold?.note?.trim();
  return note || undefined;
}

/** A row for each hold, with a button for each of its http(s) addresses.
 *  With no `holds` (a server before them), a row for each address in `urls`. */
export function holdRows(job: string, holds: readonly JobHold[] | undefined, urls: Record<string, string> | undefined): HoldView[] {
  const link = (name: string, url: string, label: string, hint?: string): HoldLink => ({
    kind: name,
    label,
    ...(hint ? { hint } : {}),
    url,
    beside: urls?.[name] === url ? holdLink(job, name) : url,
  });
  if (!holds) {
    return Object.entries(urls ?? {})
      .filter(([kind, url]) => kind && web(url))
      .map(([kind, url]) => ({ id: kind, kind, links: [link(kind, url, `Open ${kind}`)] }));
  }
  return holds.map((h) => {
    const note = holdNote(h);
    const named = Object.entries(h.links ?? {}).filter(([name, url]) => name && name !== h.kind && web(url));
    return {
      id: h.id,
      kind: h.kind,
      ...(note ? { note } : {}),
      ...(note && h.kind === "pod" ? { page: `${note} workspace` } : {}),
      ...(h.since ? { since: h.since } : {}),
      links: [...(web(h.url) ? [link(h.kind, h.url, "Open app")] : []), ...named.map(([name, url]) => link(name, url, `Open ${name}`, `Another app in this ${h.kind}: ${name} · ${hostOf(url)}`))],
    };
  });
}

/** Opens a Concept page in the Knowledge app, by its ref_id. */
export const conceptLink = (refId: string, options?: { open?: "page" | "tab" }) =>
  `?app=${encodeURIComponent("strut/knowledge")}&input=${encodeURIComponent(`node=${refId}`)}${options?.open ? `&open=${options.open}` : ""}`;

/** When a hold was taken, short: the time today, else the day and time. */
export function sinceWords(since: string | undefined, now = new Date()): string | undefined {
  const t = since ? new Date(since) : null;
  if (!t || Number.isNaN(t.getTime())) return undefined;
  const time = t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return t.toDateString() === now.toDateString() ? time : `${t.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}
