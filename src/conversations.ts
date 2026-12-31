/**
 * Conversations (plans/jamie-app.md §2): the assistant's chats as a person
 * reads them — a list, and each one's TURNS — kept by strut, so a host (Hive,
 * Peel) and strut's own app read the same thing.
 *
 * A conversation is an agent SESSION whose turns are runs of a conversation
 * workflow: one with `params.wake` (the seeded `orchestrator`). Its turns are
 * not the session's model transcript but its RUNS, each read back from its
 * log: the person's words (`input.prompt`) or a wake, the reply (`text`,
 * `ask`, the artifacts resolved), the proposals it made, the jobs it started
 * — and on a wake, what the job run it woke on delivered (`delivered`).
 *
 * Several people may share one (ruled 2026-11-04): it is listed for everyone
 * who took a turn in it (the launch's actor, else its principal), for the
 * actor its id is under (`<actor>/…`), and for whoever opened it while it was
 * SHARED — a flag that makes it readable to any actor on this strut. Taking a
 * turn makes you a participant. An ADMIN reads every one (ruled 2026-11-19,
 * plans/jamie-app.md §2.3: `everyone` on the viewer): listed from every
 * person's list, read as it is — never made theirs, nobody's seen, unread or
 * archived moved. Reading is not a turn: who may continue one is unchanged.
 *
 * Kept as files under `<dataDir>/conversations/`, on every backend:
 *
 *   sessions/<encoded id>.json  — the record: title, shared, its viewers, its
 *                                 turns (run id, workflow, who, when, status)
 *   viewers/<encoded actor>.json — one person's list: a row per conversation
 *                                 (the record's facts, copied) and their own
 *                                 archived + seen
 *   shared.json                 — the shared ones, each row the record's facts:
 *                                 every viewer's list shows them (`team`) until
 *                                 they open one
 *   changes/<YYYY-MM-DD>.log    — the ids of the conversations whose record was
 *                                 written with an `updatedAt` on that day, one a
 *                                 line, appended at each write: what `changed`
 *                                 reads, so the dream reads what changed since
 *                                 its mark and never every record
 *   built.json                  — the stamp of the one-off build below
 *   changes.json                — the stamp of the change log's one-off fill
 *
 * Written when a turn LAUNCHES and when it ENDS (createStrut's launcher), so
 * a turn that failed — which commits nothing to the session — still shows,
 * with its error. At its end the record also takes the JOBS the turn started
 * or continued (read once from its log), so a list row shows them — each
 * with its title, whether it runs, and the pull requests it delivered, read
 * from the job's record at list time. A session from before the index is built from its turn
 * lines (`SessionStore.turns`): one by one when it is read, and all of them
 * once, at the first list. Never from the runs.
 */

import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { aboutNodes, changeLinks, liveLinks, type AboutBy, type AboutChange, type AboutLink } from "./about.js";
import { promptCachePolicy, splitCanonicalModel } from "./aieo/cache.js";
import { artifactKind, type ArtifactRef } from "./artifact-refs.js";
import { filterUnknownTerms, type UnknownTerm } from "./audio/lingo.js";
import type { Flow, PreparedJob, RunAttachment, RunEvent, RunSummary, WakeMark } from "./core.js";
import { pastCut } from "./job-case.js";
import { jobRoot, readJobRecord, withLock, type JobRun } from "./jobs.js";
import { briefOf, listProposals, proposalsRoot, type Proposal, type ProposalBrief } from "./proposals.js";
import { APP_NAMESPACE, PEER_NAMESPACE, PUBLIC_NAMESPACE, appOfSession, appSessionPrefix, encodeId, hostOfSession, idProblem, type SessionStore, type SessionTurn } from "./session-store.js";
import { flowCacheTtl } from "./steps/core/agent.js";
import { enrichRunConcepts, runConcepts, type RunConcept } from "./run-concepts.js";
import { turnDoing, type TurnDoing } from "./turn-doing.js";
import type { ConceptSources } from "./concept-sources.js";
import { objectOf, turnDetails, type TurnDetails } from "./run-details.js";
import { pullRequestAt } from "./git-hosts.js";
import { localRuns, type RunStore } from "./store.js";
import { replyOf } from "./wake.js";

/** A title, at most. */
export const TITLE_MAX = 80;
/** A rename, at most. */
const RENAME_MAX = 200;
export const CONVERSATION_LIST_DEFAULT = 50;
export const CONVERSATION_LIST_MAX = 200;
export const CONVERSATION_TURNS_DEFAULT = 20;
export const CONVERSATION_TURNS_MAX = 100;
/** `get { wait }`, at most — `run/get`'s. */
export const CONVERSATION_WAIT_MAX_MS = 55_000;
/** Settled turns kept read, per process. */
const TURN_CACHE_MAX = 2_000;
/** A list row's jobs, at most: the newest. */
export const CONVERSATION_ROW_JOBS = 10;
/** Settled job runs' pull requests kept read, per process. */
const PR_CACHE_MAX = 5_000;
/** The file of the viewer with no actor (a strut with none keeps one list
 *  for everyone): `encodeURIComponent` never writes an `@`. */
const NO_ACTOR_FILE = "@none";

// ── pure ───────────────────────────────────────────────────────────────────

/** A conversation workflow: one with `params.wake`, which the wake reads
 *  too (src/wake.ts). */
export function isConversationFlow(flow: Pick<Flow, "params"> | null | undefined): boolean {
  return typeof flow?.params?.["wake"] === "string";
}

/** Where a conversation never lives: a plain peer's relays (`peer/…`) and a
 *  public run's (`public/…`, plans/paid-runs.md §6). */
export function outsideConversations(id: string): boolean {
  return id.startsWith(PEER_NAMESPACE) || id.startsWith(PUBLIC_NAMESPACE);
}

/** A package app's own chat with a viewer (`app/<app>/<viewer>/…`): a record
 *  like any other, listed by that app alone (`conversation/list { scope:
 *  "app" }`) — never in the viewer's inbox, `everyone`, shared or the dream's
 *  logs. Its viewer opens it by id in strut's own app too, to decide what
 *  only a person decides there; its next message is said in its app. */
export function isAppConversation(id: string): boolean {
  return id.startsWith(APP_NAMESPACE);
}

/** The title a first message gives: Hive's leading `@<workspace>` line
 *  (`orchestratorPrompt`) left out, whitespace as one space, cut. */
export function titleOf(prompt: unknown, max = TITLE_MAX): string {
  if (typeof prompt !== "string") return "";
  const text = prompt.replace(/^\s*@\S+[ \t]*\r?\n/, "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** The efforts a conversation may be held at (`ConversationRecord.reasoning`):
 *  the agent step's `reasoning` levels a model that thinks always takes.
 *  `none` is never one — Opus and Sonnet cannot turn thinking off, and a
 *  conversation's turns may change model — nor `minimal` or
 *  `provider-default`. A launch may still send those as its own knob. */
export const CONVERSATION_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type ConversationEffort = (typeof CONVERSATION_EFFORTS)[number];

/** When a conversation's guaranteed prompt cache runs out: its `cacheTtlMs`
 *  after `cacheAt` (or `updatedAt` on a legacy record without `cacheAt`).
 *  Undefined when no guaranteed TTL applies. */
export function cacheExpiresAt(rec: Pick<ConversationRecord, "updatedAt" | "cacheAt" | "cacheTtlMs">): string | undefined {
  if (!rec.cacheTtlMs || !(rec.cacheTtlMs > 0)) return undefined;
  const at = Date.parse(rec.cacheAt ?? rec.updatedAt);
  return !Number.isNaN(at) ? new Date(at + rec.cacheTtlMs).toISOString() : undefined;
}

/** The active cache mode for a conversation (`"timed"` when a guaranteed TTL
 *  applies, `"implicit"` for best-effort automatic caching; undefined when
 *  no known cache applies). */
export function cacheModeOf(rec: Pick<ConversationRecord, "cacheModel" | "cacheTtlMs">): "timed" | "implicit" | undefined {
  if (rec.cacheTtlMs && rec.cacheTtlMs > 0) return "timed";
  if (!rec.cacheModel) return undefined;
  const parsed = splitCanonicalModel(rec.cacheModel);
  if (!parsed) return undefined;
  return promptCachePolicy(parsed.provider, parsed.modelId).mode === "implicit" ? "implicit" : undefined;
}

/** Does `rec` hold a live, guaranteed prompt cache for a turn running on
 *  canonical `model` at `now`? False when no guaranteed TTL applies, when it
 *  expired, when `model` does not use a timed cache, or when `model` differs
 *  from `rec.cacheModel` (switching models starts cold). A legacy record with
 *  `cacheTtlMs` and no `cacheModel` still holds until its timer expires for
 *  timed models. */
export function isTimedCacheWarm(
  rec: Pick<ConversationRecord, "updatedAt" | "cacheAt" | "cacheTtlMs" | "cacheModel">,
  model: string | undefined,
  now = Date.now(),
): boolean {
  const expires = cacheExpiresAt(rec);
  if (!expires) return false;
  const expiresMs = Date.parse(expires);
  if (Number.isNaN(expiresMs) || expiresMs <= now) return false;
  if (model) {
    const parsed = splitCanonicalModel(model);
    if (!parsed || promptCachePolicy(parsed.provider, parsed.modelId).mode !== "timed") return false;
    if (rec.cacheModel && rec.cacheModel !== model) return false;
  }
  return true;
}

/** `v` when it is an effort a conversation may be held at, else undefined. */
export function conversationEffort(v: unknown): ConversationEffort | undefined {
  return (CONVERSATION_EFFORTS as readonly unknown[]).includes(v) ? (v as ConversationEffort) : undefined;
}

/** A job a turn started or continued. */
export interface TurnJob {
  job: string;
  runId: string;
  /** The job-shaped workflow the run is (`job`, `builder`): what the launch
   *  returned, else, for a start, what it asked for. Absent on a continue
   *  logged before job/continue returned it — the job's record has it. */
  workflow?: string;
}

/** A job run a wake woke on, and what it delivered: its output's
 *  `artifacts`, resolved as its `run.end` carried them. */
export interface Delivery extends TurnJob {
  workflow: string;
  artifacts: ArtifactRef[];
}

// Still importable from here; src/run-details.ts holds them.
export { turnDetails, type TurnDetails };

/** `job/start` / `job/continue` as an event names them: an agent's tool call
 *  (`tool:job_start`), or a step. The kit's `assistantJobs` reads the same. */
const JOB_TOOL = /^(tool:)?job[_/](start|continue)$/;

/** The jobs a turn's log shows it started or continued. */
export function turnJobs(events: readonly RunEvent[]): TurnJob[] {
  const starts = new Map<string, RunEvent>();
  for (const e of events) if (e.type === "step.start" && e.path) starts.set(e.path, e);
  const out: TurnJob[] = [];
  for (const e of events) {
    const tool = e.type === "step.end" ? JOB_TOOL.exec(String(e["stepType"] ?? "")) : null;
    if (!tool) continue;
    const o = objectOf(e["output"]);
    if (typeof o?.["job"] !== "string" || typeof o["runId"] !== "string") continue;
    const workflow = o["workflow"] ?? (tool[2] === "start" ? (objectOf(starts.get(e.path ?? "")?.["input"])?.["workflow"] ?? "job") : undefined);
    out.push({ job: o["job"], runId: o["runId"], ...(typeof workflow === "string" ? { workflow } : {}) });
  }
  return out;
}

// ── records ────────────────────────────────────────────────────────────────

/** One turn as the record keeps it: which run, and how it went. */
export interface ConversationRun {
  runId: string;
  workflow: string;
  /** When it launched (a turn from before the index: when it committed). */
  at: string;
  /** Who took it: the launch's actor, else its principal. */
  by?: string;
  /** Strut ran it because a job ended (src/wake.ts). */
  wake?: true;
  /** How it ended. Absent while in flight — or when the process died with
   *  it; a read asks the run. */
  status?: string;
}

export interface ConversationRecord {
  id: string;
  title: string;
  /** The title is a person's, not the first message's. */
  renamed?: true;
  createdAt: string;
  updatedAt: string;
  /** Bumped by every write: what `get { wait }` waits on. */
  rev: number;
  /** Readable to any actor on this strut, before their first turn. */
  shared?: true;
  /** The conversation it was forked from. */
  forkedFrom?: string;
  /** Everyone it is listed for (`""`: no actor). */
  viewers: string[];
  /** Oldest first. */
  turns: ConversationRun[];
  /** The jobs its turns started or continued, least recently first (a job
   *  continued again moves to the end). Absent on a record from before
   *  they were kept: filled in when it is next listed. */
  jobs?: string[];
  /** The nodes it is ABOUT (plans/work-about-a-node.md, src/about.ts):
   *  linked by `conversation/start { about }` (plans/package-seams.md §7) or
   *  `about/link`, a removed one kept marked. What `list { about }` finds. A
   *  record from before the list keeps one node's ref_id. */
  about?: AboutLink[] | string;
  /** The package whose workflow or page started it (`conversation/start`):
   *  shown as "from <package>". */
  from?: string;
  /** Its EFFORT: the `params.reasoning` its first turn launched with, when
   *  that is one of `CONVERSATION_EFFORTS`. Held while a guaranteed timed
   *  prompt cache is warm on the same model — every wake and job of it runs
   *  at this level too (createStrut's launcher) — and a person's turn may
   *  choose again when switching models, when the model has no timed cache,
   *  or after `cacheExpiresAt`. Absent: no turn chose one, and each launch's
   *  own knob stands. */
  reasoning?: ConversationEffort;
  /** Canonical `<provider>/<modelId>` that owns the active prompt cache.
   *  Updated only when a non-ACP turn commits a real model call. */
  cacheModel?: string;
  /** When the active prompt cache was last written/refreshed by a real model
   *  call (ISO, separate from `updatedAt`). Absent on legacy records (which
   *  fall back to `updatedAt` when `cacheTtlMs` is set). */
  cacheAt?: string;
  /** Guaranteed prompt-cache lifetime in ms, set ONLY when `cacheModel` has a
   *  timed cache (`mode === "timed"`). Cleared when switching to a
   *  best-effort/no-cache provider or ACP agent. */
  cacheTtlMs?: number;
  /** Its CODING AGENT: the `input.agent` its first turn launched with
   *  (plans/agent-containers.md §9.1). Fixed from then on: every later turn
   *  and wake of it runs on this agent, whatever its launch sends
   *  (createStrut's launcher), since another agent cannot continue the
   *  agent's own thread. Absent: its first turn named none. */
  agent?: string;
  /** Latest waiting question from a conversation turn, cleared on the next
   *  person turn (and merged with waiting job questions in `list`). */
  asking?: ConversationAsk;
  /** Latest ready deliverable from a conversation turn (merged with job
   *  deliverables in `list`). */
  deliverable?: ConversationDeliverable;
  /** When a person last launched a turn (non-wake), so older job asks from
   *  before the person's reply are not resurfaced. */
  lastUserAt?: string;
}

/** One person's row for a conversation: the record's facts and their own
 *  archived + seen. */
export interface ConversationEntry {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  turns: number;
  /** The last turn's status, once it ended. */
  status?: string;
  shared?: true;
  forkedFrom?: string;
  archived?: true;
  /** When this viewer last read it. */
  seenAt?: string;
  /** The record's job ids, as it keeps them. */
  jobs?: string[];
  /** Who took its first turn. In an admin's Everyone, for a row from before
   *  it was kept, the actor its id is under. */
  startedBy?: string;
  /** The nodes its live links name (the record's `about`). A row from
   *  before the list keeps one ref_id. */
  about?: string[] | string;
  /** The record's `from`, `reasoning` and `agent`. */
  from?: string;
  reasoning?: ConversationEffort;
  agent?: string;
  /** Canonical `<provider>/<modelId>` that owns the active prompt cache. */
  cacheModel?: string;
  /** Prompt-cache mode for the active cache (`"timed"` when a guaranteed TTL
   *  applies, `"implicit"` for automatic best-effort caching; omitted when none). */
  cacheMode?: "timed" | "implicit";
  /** When its guaranteed prompt cache runs out (`cacheExpiresAt`): omitted
   *  when no guaranteed TTL applies. */
  cacheExpiresAt?: string;
  /** Waiting question recorded on the conversation's own turn. */
  asking?: ConversationAsk;
  /** Ready deliverable recorded on the conversation's own turn. */
  deliverable?: ConversationDeliverable;
  /** When a person last launched a turn in this conversation. */
  lastUserAt?: string;
}

/** A row of `conversation/list`. */
export interface ConversationListItem extends Omit<ConversationEntry, "jobs" | "about" | "lastUserAt"> {
  /** The nodes it is about, by ref_id. */
  about?: string[];
  /** Something happened since `seenAt`. */
  unread: boolean;
  /** A turn of it is in flight in this process. */
  running?: true;
  /** The jobs it started or continued, most recent first (at most
   *  `CONVERSATION_ROW_JOBS`; `moreJobs` counts the rest). */
  jobs?: ConversationJob[];
  moreJobs?: number;
  /** Listed because it is SHARED, not the viewer's yet: opening it makes it
   *  theirs. Never unread. */
  team?: true;
  /** A HOST's conversation (`host/<name>/…`, plans/jamie-in-tribes.md §5.1):
   *  the host's name. Only that host takes a turn in it; a person forks it
   *  to continue. */
  host?: string;
  /** A package app's own chat (`isAppConversation`): the app's name. Only
   *  that app's page takes a turn in it; a person forks it to continue. */
  app?: string;
}

/** A job as a list row shows it. */
export interface ConversationJob {
  job: string;
  /** The job's title (its record's). */
  title?: string;
  /** A turn of it is in flight in this process. */
  running?: true;
  /** The pull requests its turns delivered, the newest first, each once. */
  prs?: ConversationPr[];
  /** A question the job's newest settled turn stopped on. */
  asking?: ConversationAsk;
  /** The newest ready deliverable the job's settled turns produced. */
  deliverable?: ConversationDeliverable;
}

/** A question a conversation (or one of its jobs) is waiting on the person to answer. */
export interface ConversationAsk {
  /** One-line question text (whitespace collapsed, capped for list rows). */
  text: string;
  /** When it was asked (ISO timestamp). */
  at: string;
  /** When a job stopped on the question: its id and title. */
  job?: string;
  jobTitle?: string;
  /** When the question asks for a secret (`ask.secret`): its NAME. */
  secret?: string;
}

/** A ready deliverable a conversation (or one of its jobs) produced. */
export interface ConversationDeliverable {
  id: string;
  kind: string;
  title: string;
  label?: string;
  summary?: string;
  /** Resolved strut path (`/jobs/<job>/files/…`, `/artifacts/<runId>/…`) or URL. */
  url?: string;
  /** Published app reference (`kind: "app"`). */
  app?: { name: string; version?: string; input?: Record<string, string> };
  /** Another strut's deliverable. */
  peer?: string;
  via?: string;
  job?: string;
  path?: string;
  /** When it was delivered (ISO timestamp). */
  at: string;
}

/** A pull request a job delivered (an artifact of kind `pull_request`), as
 *  the job reported it; its live state is the PR card's
 *  (`git/pull-request-status`). */
export interface ConversationPr {
  url: string;
  title?: string;
  /** `owner/name`. */
  repo: string;
  number: number;
  /** As reported: `open`, `draft`, `merged`, `closed`. */
  state?: string;
}

/** The pull requests among a run output's `artifacts` — `kind:
 *  "pull_request"` with a pull request's link on any forge
 *  (`pullRequestAt`) — each once. */
export function pullRequestsOf(output: unknown): ConversationPr[] {
  const list = (output as { artifacts?: unknown } | null | undefined)?.artifacts;
  if (!Array.isArray(list)) return [];
  const out: ConversationPr[] = [];
  for (const a of list as Array<Record<string, unknown>>) {
    if (a?.["kind"] !== "pull_request") continue;
    const content = objectOf(a["content"]);
    const url = typeof a["url"] === "string" ? a["url"] : typeof content?.["url"] === "string" ? content["url"] : "";
    const pr = pullRequestAt(url);
    if (!pr || out.some((p) => p.url === pr.url)) continue;
    const state = content?.["state"];
    out.push({
      url: pr.url,
      ...(typeof a["title"] === "string" && a["title"] ? { title: a["title"] } : {}),
      repo: pr.repo,
      number: pr.number,
      ...(typeof state === "string" ? { state } : {}),
    });
  }
  return out;
}

const SKIP_DELIVERABLE_KINDS = new Set(["pull_request", "claims", "log", "json", "code", "diff", "yaml"]);
const MEDIA_DELIVERABLE_KINDS = new Set(["image", "walkthrough", "video", "audio"]);

/** One-line summary of a waiting question for list rows. */
export function askLineOf(raw: string, max = 200): string {
  const text = raw.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function safeRelPath(raw: string): string | null {
  const cleaned = raw.trim().replace(/^\.?\//, "");
  if (!cleaned || cleaned.split("/").some((seg) => seg === ".." || seg === "")) return null;
  return cleaned;
}

/** The primary ready deliverable among a run output's `artifacts` (excluding
 *  pull requests, claims and reference logs/diffs/JSON), preferring primary
 *  user-facing artifacts (pages, docs, reports, apps, requirements) over
 *  verification screenshots/media. Pure — no filesystem reads. */
export function deliverableOf(output: unknown, opts: { runId: string; job?: string; at: string }): ConversationDeliverable | undefined {
  const list = (output as { artifacts?: unknown } | null | undefined)?.artifacts;
  if (!Array.isArray(list)) return undefined;
  let primary: ConversationDeliverable | undefined;
  let secondary: ConversationDeliverable | undefined;
  for (const a of list as Array<Record<string, unknown>>) {
    if (!a || typeof a !== "object") continue;
    const rawPath = typeof a["path"] === "string" ? a["path"].trim() : "";
    const rawUrl = typeof a["url"] === "string" ? a["url"].trim() : "";
    const rawApp = a["app"];
    const appName = typeof rawApp === "string" ? rawApp.trim() : typeof objectOf(rawApp)?.["name"] === "string" ? String(objectOf(rawApp)!["name"]).trim() : "";
    const peer = typeof a["peer"] === "string" && a["peer"].trim() ? a["peer"].trim() : undefined;
    const rawKind = typeof a["kind"] === "string" && a["kind"].trim() ? a["kind"].trim() : "";
    const kind = appName ? "app" : rawKind || (rawPath ? artifactKind(rawPath) : rawUrl ? "url" : "");
    if (!kind || SKIP_DELIVERABLE_KINDS.has(kind)) continue;

    let url: string | undefined;
    let app: ConversationDeliverable["app"];
    let path: string | undefined;
    let peerJob: string | undefined;
    let via: string | undefined;

    if (peer) {
      if (rawPath) path = rawPath;
      if (rawUrl) url = rawUrl;
      if (typeof a["job"] === "string" && a["job"].trim()) peerJob = a["job"].trim();
      if (typeof a["via"] === "string" && a["via"].trim()) via = a["via"].trim();
      if (!path && !url) continue;
    } else if (appName) {
      const appObj = objectOf(rawApp);
      const version = typeof a["version"] === "string" && a["version"].trim()
        ? a["version"].trim()
        : typeof appObj?.["version"] === "string" && String(appObj["version"]).trim()
          ? String(appObj["version"]).trim()
          : undefined;
      const rawInput = objectOf(a["input"]) ?? objectOf(appObj?.["input"]);
      const input = rawInput
        ? Object.fromEntries(Object.entries(rawInput).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))
        : undefined;
      app = { name: appName, ...(version ? { version } : {}), ...(input && Object.keys(input).length ? { input } : {}) };
    } else if (rawUrl) {
      url = rawUrl;
    } else if (rawPath) {
      const rel = safeRelPath(rawPath);
      if (!rel) continue;
      url = opts.job ? `/jobs/${encodeURIComponent(opts.job)}/files/${rel}` : `/artifacts/${encodeURIComponent(opts.runId)}/${rel}`;
      path = rel;
    } else {
      continue;
    }

    const title = typeof a["title"] === "string" && a["title"].trim()
      ? a["title"].trim()
      : app?.name ?? (path ? path.split("/").pop() || path : url || kind);
    const id = typeof a["id"] === "string" && a["id"].trim() ? a["id"].trim() : path || url || app?.name || title;
    const label = typeof a["label"] === "string" && a["label"].trim() ? a["label"].trim() : undefined;
    const summary = typeof a["summary"] === "string" && a["summary"].trim() ? askLineOf(a["summary"], 160) : undefined;
    const item: ConversationDeliverable = {
      id,
      kind,
      title,
      ...(label ? { label } : {}),
      ...(summary ? { summary } : {}),
      ...(url ? { url } : {}),
      ...(app ? { app } : {}),
      ...(peer ? { peer } : {}),
      ...(via ? { via } : {}),
      ...(peerJob ? { job: peerJob } : opts.job ? { job: opts.job } : {}),
      ...(path ? { path } : {}),
      at: opts.at,
    };
    if (MEDIA_DELIVERABLE_KINDS.has(kind)) {
      if (!secondary) secondary = item;
    } else {
      primary = item;
      break;
    }
  }
  return primary ?? secondary;
}

/** A conversation's jobs after more turns: each turn's jobs, a job seen
 *  again moved to the end. */
export function withJobs(prev: readonly string[], turns: readonly (readonly TurnJob[])[]): string[] {
  const out = [...prev];
  for (const t of turns) {
    for (const j of t) {
      const i = out.indexOf(j.job);
      if (i >= 0) out.splice(i, 1);
      out.push(j.job);
    }
  }
  return out;
}

/** One turn as a person reads it. */
export interface ConversationTurn {
  /** 0-based, oldest first: `before` takes it. */
  turn: number;
  runId: string;
  workflow: string;
  at: string;
  by?: string;
  /** The run's status once it settled; while not, its live state
   *  (`running`, `paused`), `stale` when no process runs it. */
  status: string;
  /** The person's words. Absent on a wake. */
  prompt?: string;
  /** A WAKE: the job run(s) it woke on (`run.start.wake`; `true` when the
   *  log has no mark). */
  wake?: WakeMark | true;
  /** A wake's job run(s) on this strut, each with what it delivered: what
   *  the person sees under the reply, so the reply need not list it. */
  delivered?: Delivery[];
  /** Every job run this wake woke on is a local job that stopped with an
   *  `ask`, so its JobCard already displays the question. */
  wakeAsked?: true;
  /** The files the person attached, each where the turn's run keeps it
   *  (`path`, read with `run/files` on the turn's run). */
  attachments?: Array<Pick<RunAttachment, "name" | "mediaType" | "size" | "path">>;
  text?: string;
  ask?: string;
  /** The NAME of a secret the reply asks the person to type into a box (`ask.secret`). */
  secret?: string;
  artifacts?: ArtifactRef[];
  error?: string;
  proposals: ProposalBrief[];
  jobs: TurnJob[];
  /** What the turn's run took, once it settled (`turnDetails`). */
  details?: TurnDetails;
  /** The Concepts its run read or was given, in the order it first did
   *  (`runConcepts`): what a page names under the reply. */
  concepts?: RunConcept[];
  /** Unfamiliar or out-of-context terms flagged on a human turn, filtered
   *  against code/URLs and the live Lingo vocabulary. */
  unknownTerms?: UnknownTerm[];
  /** While it runs: its newest tool call, or its reply as it begins, in a
   *  person's words and when it started (`turnDoing`, src/turn-doing.ts):
   *  what a page's working card says. Absent before either and once it ended. */
  doing?: TurnDoing;
}

export interface ConversationView {
  conversation: ConversationListItem;
  /** Its live links (src/about.ts): `conversation/get` names each node. */
  about?: AboutLink[];
  /** Who took a turn in it. */
  participants: string[];
  /** Job ids linked to this conversation (direct and spawned child jobs). */
  jobs?: string[];
  /** Newest first. */
  turns: ConversationTurn[];
  /** Pass as `before` for the older turns; absent at the first. */
  next?: number;
  /** Pass as `since` with `wait` to hold until the next change. */
  rev: number;
}

/** Who is asking. */
export interface ConversationViewer {
  /** Absent: no actor (a strut with none keeps one list for everyone). */
  actor?: string;
  /** The deployment's credential with no actor named: reads any
   *  conversation (it reads every run's log anyway). */
  all?: true;
  /** A person's token (`peer:person`): a fork's id must be its own. */
  person?: true;
  /** An ADMIN's read of every conversation on this strut (plans/jamie-app.md
   *  §2.3; the caller checks the role): `list` lists every one on file,
   *  whoever's; `get` and `fork` read any. A reader, never a viewer: what
   *  they read is not made theirs, its row is the record's (never unread),
   *  and every proposal made in it shows. `update` refuses it. */
  everyone?: true;
  /** A package app's page asking for its OWN chats with this viewer
   *  (`scope: "app"`): `list` and `get` see those under
   *  `app/<app>/<viewer>/` and nothing else. */
  app?: string;
}

export interface ConversationListQuery {
  /** Every word in the title — in an admin's Everyone, in the title, who
   *  started it or its host. */
  q?: string;
  /** The archived ones alone (default: the rest). A person's own: an
   *  admin's Everyone lists every one, archived or not. */
  archived?: boolean;
  limit?: number;
  /** The `next` of the page before. */
  before?: string;
  /** Only the ones about this graph node (`ConversationRecord.about`),
   *  archived or not: a lookup of "the chat about this", not the inbox. */
  about?: string;
  /** Each as it was at this time (ISO), those begun then or later left out:
   *  a run that replays a past job (`conversationsAsOf`, src/job-case.ts). */
  asOf?: string;
}

export interface ConversationGetQuery {
  session: string;
  limit?: number;
  /** Turns before this turn number (`next`). */
  before?: number;
  /** Hold up to this many ms until the conversation changes past `since`. */
  wait?: number;
  /** The `rev` the caller has; default the one it has now. */
  since?: number;
  /** As it was at this time, as a list's `asOf`. Nothing to wait for then. */
  asOf?: string;
}

export interface ConversationUpdate {
  session: string;
  /** A new title; `""` gives back the first message's. */
  title?: string;
  /** This viewer's. */
  archived?: boolean;
  /** This viewer read it now. */
  seen?: boolean;
  /** Readable to any actor on this strut. */
  shared?: boolean;
}

/** `conversation/start` (plans/package-seams.md §7): work a package starts
 *  for a person, as a new conversation of theirs. */
export interface ConversationStart {
  /** Whose: the conversation is `<person>/<12 hex>`, its first turn theirs. */
  person: string;
  /** The person's words: the first turn's prompt. */
  message: string;
  /** The job its first turn starts, with no model (`$prepared`). */
  job: PreparedJob;
  /** The graph node it is about (a ref_id): on its record. */
  about?: string;
  /** The package that started it: on its record. */
  from?: string;
  /** The run that asks: its `on:` mark (src/packages/on.ts) goes on to the
   *  job, so the job's writes stay held to the chain. */
  runId: string;
}

/** `link`: one conversation's link to a node made or removed. */
export interface ConversationLink extends AboutChange {
  session: string;
}

export interface ConversationsCapability {
  /** A new conversation whose first turn is a PREPARED one: the person's
   *  message, strut's fixed reply, the job started — awaited, so the job's
   *  id comes back. The strut server's own bag has it. */
  start?(q: ConversationStart): Promise<{ session: string; job: string }>;
  list(q: ConversationListQuery, by: ConversationViewer): Promise<{ conversations: ConversationListItem[]; next?: string }>;
  /** `null`: no such conversation, or not the viewer's to read. */
  get(q: ConversationGetQuery, by: ConversationViewer): Promise<ConversationView | null>;
  update(q: ConversationUpdate, by: ConversationViewer): Promise<ConversationListItem>;
  /** A new session with the source's messages, so the agent remembers. */
  fork(q: { session: string; id?: string }, by: ConversationViewer): Promise<ConversationListItem>;
  /** Link the conversation to a node, or unlink it (src/about.ts
   *  `changeLinks`): its live links after. A person's (`viewer`) must be
   *  one they may read; a workflow's run may link any. */
  link(q: ConversationLink, by: AboutBy & { viewer?: ConversationViewer }): Promise<AboutLink[]>;
  /** The conversations whose record changed at or after `since` (ISO 8601),
   *  whoever's list they are in, newest first: for strut's own work over
   *  them (the dream, `dream/turns`), never a person's list. Read off the
   *  day logs from `since`'s day on, so only what changed is opened.
   *  Without `since`, every conversation on file (a dream from before its
   *  mark kept one, once). `asOf`: each as it was then, as a list's. */
  changed(since?: string, asOf?: string): Promise<ConversationEntry[]>;
}

export interface Conversations extends ConversationsCapability {
  /** A turn launched on `id` (createStrut's launcher). */
  launched(
    id: string,
    turn: {
      runId: string;
      workflow: string;
      actor?: string;
      principal?: string;
      wake?: boolean;
      prompt?: unknown;
      /** A NEW conversation's (`conversation/start`): its title, the node it
       *  is about and the package that started it. Ignored on one that has
       *  a record. */
      opens?: { title?: string; about?: string; from?: string };
      /** The launch's `params.reasoning`: the conversation's effort when
       *  this is its first turn, or a person's turn with no warm timed cache
       *  for this turn's model (`ConversationRecord.reasoning`). */
      reasoning?: unknown;
      /** The launch's resolved canonical `<provider>/<modelId>` (absent for
       *  ACP turns): compared against `cacheModel` and checked for timed cache
       *  behavior when deciding whether effort is locked. */
      model?: string;
      /** The launch's `input.agent`: the conversation's agent when this is
       *  its first turn (`ConversationRecord.agent`). */
      agent?: unknown;
    },
  ): Promise<Pick<ConversationRecord, "reasoning" | "agent">>;
  /** …and ended. */
  ended(id: string, runId: string, status: string): Promise<void>;
  /** Link a launched job (including child jobs spawned inside another job) to
   *  this conversation's `jobs` list immediately, without marking it unread. */
  noteJob(id: string, job: string): Promise<void>;
  /** A live turn's state changed (e.g. cancelling): bump rev so `wait` wakes. */
  touch(id: string): Promise<void>;
  /** The record on file, or null: never built here, so a session that is
   *  no conversation costs a file read (the graph projection's reader). */
  record(id: string): Promise<ConversationRecord | null>;
  /** What the job run(s) a wake woke on delivered: a wake turn's
   *  `delivered`, on the index and on its `run.end` alike. */
  delivered(mark: WakeMark): Promise<Delivery[]>;
  /** May `actor` take a turn in `id`, a session that is not under their own
   *  id (plans/jamie-app.md §2.2)? `true` when it is a conversation they
   *  took a turn in, or a shared one; `false` when it is a conversation
   *  they may not continue; `null` when it is no conversation (never one,
   *  or outside the index: `peer/…`, `app/…`). Built from the session the
   *  first time, as a read is. */
  mayContinue(id: string, actor: string): Promise<boolean | null>;
}

export interface ConversationsDeps {
  dataDir: string;
  store: RunStore;
  sessions: SessionStore;
  getWorkflow(name: string): Promise<Flow>;
  /** A turn of `id` is in flight in this process. */
  running(id: string): boolean;
  /** A live run's state (`running`, `paused`), else undefined. */
  liveState(workflow: string, runId: string): string | undefined;
  artifactRefs(runId: string, output: unknown, job: string | undefined): Promise<ArtifactRef[] | undefined>;
  /** Enriches `turns[].concepts` with seeded status for historical logs. */
  conceptSources?: Pick<ConceptSources, "fromGitByRefs">;
  /** Live Lingo vocabulary words, used to filter already-known terms out of
   *  `ConversationTurn.unknownTerms`. Absent when no graph is wired. */
  lingoWords?: () => Promise<readonly string[]>;
}

// ── files ──────────────────────────────────────────────────────────────────

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf-8")) as T;
  } catch {
    return null;
  }
}

/** Whole, through a temp file and a rename. */
async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.tmp`, JSON.stringify(value), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

const keyOf = (by: ConversationViewer) => by.actor ?? "";
/** A row's nodes: a list, or one ref_id on a row from before the list. */
const nodesOf = (v: unknown): string[] => (typeof v === "string" ? (v ? [v] : []) : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
/** A host's conversation (`host/<name>/…`) is nobody's own: the host opened
 *  it, and it is listed for each person who took a turn in it. */
const isOwn = (id: string, actor: string | undefined) => !!actor && !hostOfSession(id) && (id === actor || id.startsWith(`${actor}/`));
/** The actor an id is under (`<actor>/…`): listed for them. None for a host's or an app's. */
const ownerOf = (id: string) => (id.includes("/") && !hostOfSession(id) && !isAppConversation(id) ? id.slice(0, id.indexOf("/")) : undefined);

/** A record's facts, as a list row copies them. */
type Facts = Omit<ConversationEntry, "archived" | "seenAt">;

function factsOf(rec: ConversationRecord): Facts {
  const last = rec.turns[rec.turns.length - 1];
  const mode = cacheModeOf(rec);
  const expires = cacheExpiresAt(rec);
  return {
    id: rec.id,
    title: rec.title,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    turns: rec.turns.length,
    ...(last?.status ? { status: last.status } : {}),
    ...(rec.shared ? { shared: true as const } : {}),
    ...(rec.forkedFrom ? { forkedFrom: rec.forkedFrom } : {}),
    ...(rec.jobs ? { jobs: rec.jobs } : {}),
    ...(rec.turns[0]?.by ? { startedBy: rec.turns[0].by } : {}),
    ...(aboutNodes(rec.about).length ? { about: aboutNodes(rec.about) } : {}),
    ...(rec.from ? { from: rec.from } : {}),
    ...(rec.reasoning ? { reasoning: rec.reasoning } : {}),
    ...(rec.agent ? { agent: rec.agent } : {}),
    ...(rec.cacheModel ? { cacheModel: rec.cacheModel } : {}),
    ...(mode ? { cacheMode: mode } : {}),
    ...(expires ? { cacheExpiresAt: expires } : {}),
    ...(rec.asking ? { asking: rec.asking } : {}),
    ...(rec.deliverable ? { deliverable: rec.deliverable } : {}),
    ...(rec.lastUserAt ? { lastUserAt: rec.lastUserAt } : {}),
  };
}

const recordFileIn = (dataDir: string, id: string) => join(dataDir, "conversations", "sessions", `${encodeId(id)}.json`);

/** The index's records alone, read from `dataDir` and never built: what
 *  the graph projection reads, for a caller without the index (the
 *  `graph/project` step). A session that is no conversation costs a file
 *  read. */
export function conversationRecords(dataDir: string): Pick<Conversations, "record"> {
  return { record: (id) => (idProblem(id) ? Promise.resolve(null) : readJson<ConversationRecord>(recordFileIn(dataDir, id))) };
}

// ── the index ──────────────────────────────────────────────────────────────

export function createConversations(deps: ConversationsDeps): Conversations {
  const root = join(deps.dataDir, "conversations");
  const recordFile = (id: string) => recordFileIn(deps.dataDir, id);
  const viewerFile = (key: string) => join(root, "viewers", `${key ? encodeId(key) : NO_ACTOR_FILE}.json`);
  const builtFile = join(root, "built.json");
  const sharedFile = join(root, "shared.json");
  const changesDir = join(root, "changes");
  const loggedFile = join(root, "changes.json");
  /** The shared ones' rows, by id: one file, so a list never opens their
   *  records. A file from before the rows holds `ids` alone, each record
   *  read until its next write. */
  const readShared = async (): Promise<Record<string, Facts>> => {
    const f = (await readJson<{ ids?: string[]; conversations?: Record<string, Facts> }>(sharedFile)) ?? {};
    const rows = { ...(f.conversations ?? {}) };
    for (const id of f.ids ?? []) {
      const rec = rows[id] ? null : await readRecord(id);
      if (rec?.shared) rows[id] = factsOf(rec);
    }
    return rows;
  };
  /** A shared conversation's row put in (its facts now), an unshared one's taken out. */
  const putShared = (rec: ConversationRecord) =>
    withLock(sharedFile, async () => {
      const rows = await readShared();
      if (rec.shared) rows[rec.id] = factsOf(rec);
      else if (rows[rec.id]) delete rows[rec.id];
      else return;
      await writeJson(sharedFile, { conversations: rows });
    });
  /** The day log of `updatedAt`'s day gets the ids, one a line. */
  const logChanges = async (day: string, ids: readonly string[]) => {
    await mkdir(changesDir, { recursive: true, mode: 0o700 });
    await appendFile(join(changesDir, `${day}.log`), ids.map((id) => `${encodeId(id)}\n`).join(""), { mode: 0o600 });
  };
  /** The rev of each record written in this process: `wait` polls it. */
  const revs = new Map<string, number>();
  /** Prompts of newly launched turns until `run.start` / summary flushes to
   *  disk: `launched()` bumps `rev` before `runWorkflow()` writes `run.start`,
   *  so a poll waking in that window still reads the person's message. */
  const launchedPrompts = new Map<string, string>();
  /** Settled turns, read once: a settled run never changes. Proposals are
   *  read each time (a person decides them later). */
  const settled = new Map<string, Omit<ConversationTurn, "turn" | "proposals">>();

  const readRecord = (id: string) => readJson<ConversationRecord>(recordFile(id));

  /** Is `workflow` a conversation workflow? Asked per build. */
  const conversationFlow = async (name: string, cache: Map<string, boolean>): Promise<boolean> => {
    let yes = cache.get(name);
    if (yes === undefined) {
      yes = isConversationFlow(await deps.getWorkflow(name).catch(() => null));
      cache.set(name, yes);
    }
    return yes;
  };

  /** A turn's first message (`input.prompt`), from its run. */
  const firstPrompt = async (t: Pick<SessionTurn, "workflow" | "runId"> | undefined): Promise<unknown> => {
    if (!t) return undefined;
    const summary = await deps.store.getRunSummary(t.workflow, t.runId).catch(() => null);
    if (summary) return (summary.input as Record<string, unknown> | undefined)?.["prompt"];
    const start = (await deps.store.getRunEvents(t.workflow, t.runId).catch(() => [])).find((e) => e.type === "run.start");
    return (start?.["input"] as Record<string, unknown> | undefined)?.["prompt"];
  };

  /** A record for a session from before the index, from its turn lines —
   *  `null` when it has none, or is not a conversation. */
  const buildRecord = async (id: string, cache = new Map<string, boolean>()): Promise<ConversationRecord | null> => {
    if (idProblem(id) || outsideConversations(id)) return null;
    const lines = await deps.sessions.turns(id).catch(() => []);
    let conversation = false;
    for (const w of new Set(lines.map((t) => t.workflow))) if (await conversationFlow(w, cache)) conversation = true;
    if (!lines.length || !conversation) return null;
    const turns: ConversationRun[] = [];
    for (const t of lines) {
      if (turns.some((r) => r.runId === t.runId)) continue;
      const by = t.actor ?? t.principal;
      turns.push({ runId: t.runId, workflow: t.workflow, at: t.at, ...(by ? { by } : {}), ...(t.wake ? { wake: true as const } : {}), status: "success" });
    }
    const owner = ownerOf(id);
    const lastEffective = [...lines].reverse().find((t) => t.provider === "acp" || (t.count > 0 && !t.scripted));
    let cacheFields: Pick<ConversationRecord, "cacheModel" | "cacheAt" | "cacheTtlMs"> = {};
    if (lastEffective && lastEffective.provider && lastEffective.provider !== "acp" && lastEffective.model) {
      const provider = lastEffective.provider;
      const modelId = lastEffective.model.startsWith(`${provider}/`) ? lastEffective.model.slice(provider.length + 1) : lastEffective.model;
      const wf = await deps.getWorkflow(lastEffective.workflow).catch(() => null);
      const ttlMs = promptCachePolicy(provider, modelId, flowCacheTtl(wf)).ttlMs;
      cacheFields = {
        cacheModel: `${provider}/${modelId}`,
        cacheAt: lastEffective.cacheAt ?? lastEffective.at,
        ...(ttlMs ? { cacheTtlMs: ttlMs } : {}),
      };
    }
    return {
      id,
      title: titleOf(await firstPrompt(lines.find((t) => !t.wake))),
      createdAt: lines[0]!.at,
      updatedAt: lines[lines.length - 1]!.at,
      rev: 1,
      viewers: [...new Set([...turns.map((t) => t.by ?? ""), ...(owner ? [owner] : [])])],
      turns,
      ...cacheFields,
    };
  };

  /** After a record is written: its rev, its viewers' rows, the shared
   *  row (when it is or was shared), the day log of its `updatedAt`. */
  const written = async (rec: ConversationRecord, seen: readonly string[] = [], wasShared = false) => {
    revs.set(rec.id, rec.rev);
    if (isAppConversation(rec.id)) return;
    await logChanges(rec.updatedAt.slice(0, 10), [rec.id]);
    await refreshViewers(rec, seen);
    if (rec.shared || wasShared) await putShared(rec);
  };

  /** Copy the record's facts onto each viewer's row; `seen` marks the
   *  given viewers as having read it now (a turn they launched, a build of
   *  history they had). */
  const refreshViewers = async (rec: ConversationRecord, seen: readonly string[] = []) => {
    const facts = factsOf(rec);
    for (const v of rec.viewers) {
      await withLock(viewerFile(v), async () => {
        const idx = (await readJson<{ conversations: Record<string, ConversationEntry> }>(viewerFile(v))) ?? { conversations: {} };
        const prev = idx.conversations[rec.id];
        idx.conversations[rec.id] = {
          ...facts,
          ...(prev?.archived ? { archived: true as const } : {}),
          ...(seen.includes(v) ? { seenAt: new Date().toISOString() } : prev?.seenAt ? { seenAt: prev.seenAt } : {}),
        };
        await writeJson(viewerFile(v), idx);
      });
    }
  };

  /** Change a conversation's record under its lock: read it (or build it
   *  from the session), edit, write, copy to the viewers. `edit` returns
   *  false to write nothing. */
  const mutate = (
    id: string,
    edit: (rec: ConversationRecord | null) => ConversationRecord | null | false,
    seen: (rec: ConversationRecord) => readonly string[] = () => [],
  ): Promise<ConversationRecord | null> =>
    withLock(recordFile(id), async () => {
      const prev = (await readRecord(id)) ?? (await buildRecord(id));
      const rec = edit(prev ? structuredClone(prev) : null);
      if (rec === false || rec === null) return prev;
      rec.rev = (prev?.rev ?? 0) + 1;
      await writeJson(recordFile(id), rec);
      await written(rec, seen(rec), !!prev?.shared);
      return rec;
    });

  /** The record of a session from before the index, built once (under its
   *  lock, as a write: two readers build it once). Its viewers have read
   *  its history. */
  const buildOnce = (id: string, cache?: Map<string, boolean>): Promise<ConversationRecord | null> =>
    withLock(recordFile(id), async () => {
      const again = await readRecord(id);
      if (again) return again;
      const built = await buildRecord(id, cache);
      if (!built) return null;
      await writeJson(recordFile(id), built);
      await written(built, built.viewers);
      return built;
    });

  /** The record, built from the session the first time it is read. */
  const recordOf = async (id: string): Promise<ConversationRecord | null> =>
    (await readRecord(id)) ?? (idProblem(id) || outsideConversations(id) ? null : buildOnce(id));

  /** Every session from before the index, once: what the first list needs
   *  (a viewer's row is written only when their conversation is). `apps`: a
   *  package app's chats too, which an index built before them left out. */
  let building: Promise<void> | undefined;
  const ensureBuilt = () =>
    (building ??= (async () => {
      if ((await readJson<{ apps?: true }>(builtFile))?.apps) return;
      const cache = new Map<string, boolean>();
      for (const info of await deps.sessions.list().catch(() => [])) {
        if (!outsideConversations(info.id) && !(await readRecord(info.id))) await buildOnce(info.id, cache);
      }
      await writeJson(builtFile, { at: new Date().toISOString(), apps: true });
    })().catch((err) => {
      building = undefined;
      throw err;
    }));

  /** The day logs from before they were kept: every record put in the log
   *  of its `updatedAt`'s day, once (`changes.json`). Every write since
   *  logs itself. */
  let logging: Promise<void> | undefined;
  const ensureLogged = () =>
    (logging ??= (async () => {
      if (await readJson(loggedFile)) return;
      const byDay = new Map<string, string[]>();
      for (const n of await readdir(join(root, "sessions")).catch(() => [] as string[])) {
        const rec = n.endsWith(".json") ? await readRecord(decodeURIComponent(n.slice(0, -".json".length))) : null;
        if (rec && !isAppConversation(rec.id)) byDay.set(rec.updatedAt.slice(0, 10), [...(byDay.get(rec.updatedAt.slice(0, 10)) ?? []), rec.id]);
      }
      for (const [day, ids] of byDay) await logChanges(day, ids);
      await writeJson(loggedFile, { at: new Date().toISOString() });
    })().catch((err) => {
      logging = undefined;
      throw err;
    }));

  const canRead = (rec: ConversationRecord, by: ConversationViewer) => {
    if (by.app) return isAppConversation(rec.id) && !!by.actor && rec.id.startsWith(appSessionPrefix(by.app, by.actor));
    if (isAppConversation(rec.id)) return !!by.all || (!!by.actor && rec.viewers.includes(by.actor));
    return !!by.all || !!by.everyone || rec.viewers.includes(keyOf(by)) || !!rec.shared || isOwn(rec.id, by.actor);
  };

  /** A row as an admin's Everyone shows it: the record's facts, who
   *  started it (a row from before that was kept: whose id it is under),
   *  never unread — nobody's seen is theirs to read. */
  const everyoneItem = (e: Facts, asOf?: string): ConversationListItem => {
    const owner = e.startedBy ?? ownerOf(e.id);
    return { ...itemOf({ ...e, ...(owner ? { startedBy: owner } : {}) }, asOf), unread: false };
  };

  /** Every conversation on file, once, for an admin's Everyone: the rows of
   *  every person's list merged (each a copy of its record's facts, written
   *  at every write), so a list opens one file per person, never the
   *  records. Their own archived and seen are left out. */
  const everyRow = async (): Promise<Facts[]> => {
    const dir = join(root, "viewers");
    const rows = new Map<string, Facts>();
    for (const n of await readdir(dir).catch(() => [] as string[])) {
      if (!n.endsWith(".json")) continue;
      const idx = await readJson<{ conversations: Record<string, ConversationEntry> }>(join(dir, n));
      for (const { archived: _archived, seenAt: _seen, ...e } of Object.values(idx?.conversations ?? {})) {
        const had = rows.get(e.id);
        if (!had || had.updatedAt < e.updatedAt) rows.set(e.id, e);
      }
    }
    return [...rows.values()];
  };

  /** An app's own chats with its viewer, off their records: they have no
   *  row in anyone's list. */
  const appRows = async (app: string, actor: string): Promise<Facts[]> => {
    const prefix = encodeId(appSessionPrefix(app, actor));
    const names = (await readdir(join(root, "sessions")).catch(() => [] as string[])).filter((n) => n.startsWith(prefix) && n.endsWith(".json"));
    const recs = await Promise.all(names.map((n) => readJson<ConversationRecord>(join(root, "sessions", n))));
    return recs.flatMap((r) => (r ? [factsOf(r)] : []));
  };

  /** The viewer's row; adds them as a viewer first when they are not one
   *  (a shared conversation they opened, their own id). An admin's
   *  Everyone reads it as it is: never added, nothing of theirs on it. */
  const entryOf = async (rec: ConversationRecord, by: ConversationViewer): Promise<ConversationListItem> => {
    if (isAppConversation(rec.id)) return itemOf(factsOf(rec));
    if (by.everyone) return everyoneItem(factsOf(rec));
    const key = keyOf(by);
    if (!rec.viewers.includes(key) && !by.all) {
      rec = (await mutate(rec.id, (r) => (r && !r.viewers.includes(key) ? { ...r, viewers: [...r.viewers, key] } : false))) ?? rec;
    }
    const idx = await readJson<{ conversations: Record<string, ConversationEntry> }>(viewerFile(key));
    return itemOf(idx?.conversations[rec.id] ?? factsOf(rec));
  };

  /** The jobs of `ids` made before `cut`. */
  const jobsBefore = async (ids: readonly string[], cut: string): Promise<string[]> => {
    const made = await Promise.all(ids.map((id) => readJobRecord(jobRoot(deps.dataDir, id)).catch(() => null)));
    return ids.filter((_, i) => !pastCut(cut, made[i]?.createdAt));
  };

  /** A record as it was at `cut`: the turns begun before it, and nothing a
   *  later one left. Null when it began then or later. A turn begun before
   *  it is whole, its reply too. */
  const recordAsOf = async (rec: ConversationRecord, cut: string): Promise<ConversationRecord | null> => {
    const turns = rec.turns.filter((t) => !pastCut(cut, t.at));
    if (pastCut(cut, rec.createdAt) || (rec.turns.length && !turns.length)) return null;
    const { asking, deliverable, lastUserAt: _last, cacheModel: _model, cacheAt: _at, cacheTtlMs: _ttl, ...then } = rec;
    const lastUserAt = turns.filter((t) => !t.wake).at(-1)?.at;
    return {
      ...then,
      turns,
      updatedAt: pastCut(cut, rec.updatedAt) ? (turns.at(-1)?.at ?? rec.createdAt) : rec.updatedAt,
      ...(rec.jobs ? { jobs: await jobsBefore(rec.jobs, cut) } : {}),
      ...(asking && !pastCut(cut, asking.at) ? { asking } : {}),
      ...(deliverable && !pastCut(cut, deliverable.at) ? { deliverable } : {}),
      ...(lastUserAt ? { lastUserAt } : {}),
    };
  };

  /** Rows as they were at `cut`, those of later conversations left out. */
  const rowsAsOf = async (rows: ConversationEntry[], cut: string): Promise<ConversationEntry[]> => {
    const then = await Promise.all(
      rows.map(async (e) => {
        const rec = pastCut(cut, e.createdAt) ? null : await readRecord(e.id);
        const was = rec && (await recordAsOf(rec, cut));
        return was ? { ...factsOf(was), ...(e.archived ? { archived: true as const } : {}), ...(e.seenAt && !pastCut(cut, e.seenAt) ? { seenAt: e.seenAt } : {}) } : null;
      }),
    );
    return then.filter((e) => e !== null);
  };

  /** `asOf`: a row of `rowsAsOf`, whose running turn is not of that time. */
  const itemOf = ({ jobs: _jobs, about, lastUserAt: _lastUserAt, asking, ...e }: ConversationEntry, asOf?: string): ConversationListItem => {
    const host = hostOfSession(e.id);
    const app = isAppConversation(e.id) ? appOfSession(e.id, e.startedBy ?? "") : undefined;
    const isRunning = !asOf && deps.running(e.id);
    return {
      ...e,
      ...(nodesOf(about).length ? { about: nodesOf(about) } : {}),
      // Nothing keeps when a viewer saw an app's own chat.
      unread: !isAppConversation(e.id) && (!e.seenAt || e.seenAt < e.updatedAt),
      ...(isRunning ? { running: true as const } : {}),
      ...(!isRunning && asking ? { asking } : {}),
      ...(host ? { host } : {}),
      ...(app ? { app } : {}),
    };
  };

  /** The jobs a conversation's turns started or continued, in turn order.
   *  Read from this disk only: it runs for every listed record with none
   *  kept, and must not restore each old turn from the run archive. */
  const jobsOfTurns = async (turns: readonly ConversationRun[]): Promise<TurnJob[]> => {
    const out: TurnJob[] = [];
    const runs = localRuns(deps.store);
    for (const t of turns) out.push(...turnJobs(await runs.getRunEvents(t.workflow, t.runId).catch(() => [] as RunEvent[])));
    return out;
  };

  /** A record from before its jobs were kept: read them from its turns,
   *  once, in the background (the next list shows them). */
  const backfilling = new Set<string>();
  const backfillJobs = (id: string) => {
    if (backfilling.has(id)) return;
    backfilling.add(id);
    void (async () => {
      const rec = await readRecord(id);
      if (!rec || rec.jobs) return;
      const jobs = await jobsOfTurns(rec.turns.filter((t) => t.status));
      // Never `mutate`: a record gone meanwhile is not built again here.
      await withLock(recordFile(id), async () => {
        const r = await readRecord(id);
        if (!r || r.jobs) return;
        r.jobs = withJobs([], [jobs]);
        r.rev += 1;
        await writeJson(recordFile(id), r);
        await written(r, [], r.shared);
      });
    })()
      .catch((err) => console.error(`[conversations] ${id}: its jobs:`, err))
      .finally(() => backfilling.delete(id));
  };

  /** A settled job run's pull requests, ask and ready deliverable, read once. */
  interface JobRunBrief {
    prs: ConversationPr[];
    ask?: { text: string; at: string; secret?: string };
    deliverable?: ConversationDeliverable;
  }
  const runBriefs = new Map<string, JobRunBrief>();
  const briefOfRun = async (r: JobRun, job: string): Promise<JobRunBrief> => {
    const hit = runBriefs.get(r.runId);
    if (hit) return hit;
    const summary = await deps.store.getRunSummary(r.workflow, r.runId).catch(() => null);
    if (!summary) return { prs: [] };
    const at = summary.finishedAt ?? r.at ?? new Date().toISOString();
    const prs = summary.status === "success" ? pullRequestsOf(summary.output) : [];
    const reply = summary.status === "success" ? replyOf(summary.output) : {};
    const ask = reply.ask ? { text: askLineOf(reply.ask), at, ...(reply.secret ? { secret: reply.secret } : {}) } : undefined;
    const deliverable = summary.status === "success" ? deliverableOf(summary.output, { runId: r.runId, job, at }) : undefined;
    const brief: JobRunBrief = { prs, ...(ask ? { ask } : {}), ...(deliverable ? { deliverable } : {}) };
    if (runBriefs.size >= PR_CACHE_MAX) runBriefs.delete(runBriefs.keys().next().value!);
    runBriefs.set(r.runId, brief);
    return brief;
  };

  /** A job as a row shows it: its record's title, whether a turn of it is
   *  live here, the pull requests its turns delivered, any active question
   *  from its newest settled turn, and its newest ready deliverable. */
  const jobBrief = async (job: string): Promise<ConversationJob> => {
    const rec = await readJobRecord(jobRoot(deps.dataDir, job)).catch(() => null);
    const turns = (rec?.runs ?? []).filter((r) => !r.parentRunId);
    const running = turns.slice(-3).some((r) => deps.liveState(r.workflow, r.runId) !== undefined);
    const prs: ConversationPr[] = [];
    let asking: ConversationAsk | undefined;
    let deliverable: ConversationDeliverable | undefined;
    for (let i = turns.length - 1; i >= 0; i--) {
      const b = await briefOfRun(turns[i]!, job);
      for (const p of b.prs) if (!prs.some((q) => q.url === p.url)) prs.push(p);
      if (i === turns.length - 1 && !running && b.ask) {
        asking = {
          text: b.ask.text,
          at: b.ask.at,
          job,
          ...(rec?.title ? { jobTitle: rec.title } : {}),
          ...(b.ask.secret ? { secret: b.ask.secret } : {}),
        };
      }
      if (!deliverable && b.deliverable) deliverable = b.deliverable;
    }
    return {
      job,
      ...(rec?.title ? { title: rec.title } : {}),
      ...(running ? { running: true as const } : {}),
      ...(prs.length ? { prs } : {}),
      ...(asking ? { asking } : {}),
      ...(deliverable ? { deliverable } : {}),
    };
  };

  const withJobBriefs = async (
    item: ConversationListItem,
    ids: readonly string[] | undefined,
    lastUserAt?: string,
  ): Promise<ConversationListItem> => {
    if (!ids?.length) return item;
    const newest = ids.slice(-CONVERSATION_ROW_JOBS).reverse();
    const jobs = await Promise.all(newest.map(jobBrief));
    let asking = item.running ? undefined : item.asking;
    if (!item.running) {
      for (const j of jobs) {
        if (!j.asking || j.running) continue;
        if (lastUserAt && j.asking.at < lastUserAt) continue;
        if (!asking || j.asking.at > asking.at) asking = j.asking;
      }
    }
    let deliverable = item.deliverable;
    for (const j of jobs) {
      if (!j.deliverable) continue;
      if (!deliverable || j.deliverable.at > deliverable.at) deliverable = j.deliverable;
    }
    return {
      ...item,
      jobs,
      ...(ids.length > newest.length ? { moreJobs: ids.length - newest.length } : {}),
      ...(asking ? { asking } : {}),
      ...(deliverable ? { deliverable } : {}),
    };
  };

  /** What the job runs a wake woke on delivered, and whether every woken item
   *  is a local job that stopped with an `ask` (so its card owns the question).
   *  Another strut's is what its mark carries. */
  const wakeJobsOf = async (mark: WakeMark): Promise<{ delivered: Delivery[]; asked: boolean }> => {
    const out: Delivery[] = [];
    const items = [mark, ...(mark.also ?? [])];
    let askedCount = 0;
    for (const w of items) {
      if (w.peer && w.job && w.artifacts?.length) out.push({ job: w.job, runId: w.runId, workflow: "job", artifacts: w.artifacts });
      // A decision delivered nothing new: its card is in the thread.
      if (w.peer || w.proposal || !w.job) continue;
      const rec = await readJobRecord(jobRoot(deps.dataDir, w.job)).catch(() => null);
      const workflow = rec?.runs?.find((r) => r.runId === w.runId)?.workflow;
      if (!workflow) continue;
      const summary = await deps.store.getRunSummary(workflow, w.runId).catch(() => null);
      const output = summary
        ? summary.status === "success" ? summary.output : undefined
        : (await deps.store.getRunEvents(workflow, w.runId).catch(() => [] as RunEvent[])).find((e) => e.type === "run.end")?.["output"];
      if (output !== undefined && replyOf(output).ask) askedCount++;
      const artifacts = output === undefined ? undefined : await deps.artifactRefs(w.runId, output, w.job).catch(() => undefined);
      if (artifacts?.length) out.push({ job: w.job, runId: w.runId, workflow, artifacts });
    }
    return { delivered: out, asked: items.length > 0 && askedCount === items.length };
  };

  const deliveredBy = async (mark: WakeMark): Promise<Delivery[]> => (await wakeJobsOf(mark)).delivered;

  const rawUnknownTermsOf = (output: unknown): UnknownTerm[] | undefined => {
    const raw = (output as { unknownTerms?: unknown } | null | undefined)?.unknownTerms;
    if (!Array.isArray(raw) || !raw.length) return undefined;
    const out: UnknownTerm[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const word = typeof (item as Record<string, unknown>)["word"] === "string" ? String((item as Record<string, unknown>)["word"]).trim() : "";
      if (!word) continue;
      const s = typeof (item as Record<string, unknown>)["suggestion"] === "string" ? String((item as Record<string, unknown>)["suggestion"]).trim() : "";
      out.push(s ? { word, suggestion: s } : { word });
    }
    return out.length ? out : undefined;
  };

  /** Filter a turn's `unknownTerms` against the live Lingo vocabulary without
   *  mutating the cached settled turn, so newly saved Lingo words disappear on
   *  the next read. */
  const applyLiveLingo = async (
    turn: Omit<ConversationTurn, "turn" | "proposals">,
  ): Promise<Omit<ConversationTurn, "turn" | "proposals">> => {
    if (!turn.unknownTerms?.length || !deps.lingoWords || turn.prompt === undefined) return turn;
    const known = await deps.lingoWords().catch(() => [] as readonly string[]);
    if (!known.length) return turn;
    const filtered = filterUnknownTerms(turn.unknownTerms, turn.prompt, known);
    if (filtered.length === turn.unknownTerms.length) return turn;
    const { unknownTerms: _drop, ...rest } = turn;
    return filtered.length ? { ...rest, unknownTerms: filtered } : rest;
  };

  /** One turn, read from its run. */
  const readTurn = async (t: ConversationRun): Promise<Omit<ConversationTurn, "turn" | "proposals">> => {
    const key = `${t.workflow}/${t.runId}`;
    const hit = settled.get(key);
    if (hit) return applyLiveLingo(hit);
    const [summary, events] = await Promise.all([
      deps.store.getRunSummary(t.workflow, t.runId).catch(() => null) as Promise<RunSummary | null>,
      deps.store.getRunEvents(t.workflow, t.runId).catch(() => [] as RunEvent[]),
    ]);
    const start = events.find((e) => e.type === "run.start");
    // The run's end as its log says it: written before the summary (the
    // index records a turn's end from this event, before `finalize`).
    const terminal = events.find((e) => e.type === "run.end" || e.type === "run.error" || e.type === "run.cancelled");
    const ended = summary?.status ?? (terminal ? (terminal.type === "run.end" ? "success" : terminal.type === "run.error" ? "error" : "cancelled") : undefined);
    const output = summary ? summary.output : terminal?.type === "run.end" ? terminal["output"] : undefined;
    const error = summary?.error?.message ?? (terminal?.["error"] as { message?: string } | undefined)?.message;
    const input = (summary?.input ?? start?.["input"]) as Record<string, unknown> | undefined;
    const mark = start?.["wake"] as WakeMark | undefined;
    const attachments = (start?.["attachments"] as RunAttachment[] | undefined)?.map((a) => ({ name: a.name, mediaType: a.mediaType, size: a.size, path: a.path }));
    const reply = ended ? replyOf(output) : {};
    const job = summary?.job ?? (start?.["job"] as string | undefined);
    const artifacts = ended === "success" ? await deps.artifactRefs(t.runId, output, job).catch(() => undefined) : undefined;
    const woken = mark && ended ? await wakeJobsOf(mark) : undefined;
    const delivered = woken?.delivered;
    const concepts = await enrichRunConcepts(runConcepts(events), deps.conceptSources);
    const doing = ended ? undefined : turnDoing(events);
    const inputPrompt = typeof input?.["prompt"] === "string" ? input["prompt"] : undefined;
    const prompt = inputPrompt ?? (!summary && !start ? launchedPrompts.get(key) : undefined);
    if (summary || start) launchedPrompts.delete(key);
    const isHumanTurn = !(t.wake || mark) && prompt !== undefined;
    const rawTerms = ended === "success" && isHumanTurn ? rawUnknownTermsOf(output) : undefined;
    const unknownTerms = rawTerms && prompt !== undefined ? filterUnknownTerms(rawTerms, prompt) : undefined;
    const turn: Omit<ConversationTurn, "turn" | "proposals"> = {
      runId: t.runId,
      workflow: t.workflow,
      at: t.at,
      ...(t.by ? { by: t.by } : {}),
      status: ended ?? deps.liveState(t.workflow, t.runId) ?? t.status ?? "stale",
      ...(t.wake || mark ? { wake: mark ?? (true as const) } : prompt !== undefined ? { prompt } : {}),
      ...(delivered?.length ? { delivered } : {}),
      ...(woken?.asked ? { wakeAsked: true as const } : {}),
      ...(attachments?.length ? { attachments } : {}),
      ...reply,
      ...(artifacts?.length ? { artifacts } : {}),
      ...(error ? { error } : {}),
      jobs: turnJobs(events),
      // A parked run's summary is not its end.
      ...(summary && ended && summary.status !== "waiting" ? { details: turnDetails(summary, events) } : {}),
      ...(concepts.length ? { concepts } : {}),
      ...(unknownTerms?.length ? { unknownTerms } : {}),
      ...(doing ? { doing } : {}),
    };
    // Kept once its summary is written too: the log's end comes first, and a
    // turn read between the two (a view woken by the end) has no details yet.
    if (ended && summary) {
      if (settled.size >= TURN_CACHE_MAX) settled.delete(settled.keys().next().value!);
      settled.set(key, turn);
    }
    return applyLiveLingo(turn);
  };

  const notFound = (id: string) => new Error(`No conversation "${id}" (or not yours to read)`);

  return {
    async mayContinue(id, actor) {
      const rec = await recordOf(id);
      if (!rec) return null;
      return !!rec.shared || rec.turns.some((t) => t.by === actor);
    },
    async launched(id, t) {
      const by = t.actor ?? t.principal;
      const rec = await mutate(
        id,
        (rec) => {
          if (rec?.turns.some((r) => r.runId === t.runId)) return false; // a resume
          const nowMs = Date.now();
          const now = new Date(nowMs).toISOString();
          const owner = ownerOf(id);
          const opens = rec ? undefined : t.opens;
          const next: ConversationRecord = rec ?? {
            id,
            title: opens?.title ? titleOf(opens.title) : "",
            createdAt: now,
            updatedAt: now,
            rev: 0,
            viewers: owner ? [owner] : [],
            turns: [],
            jobs: [],
            // A package's: the person may unlink it, and the package not again.
            ...(opens?.about ? { about: changeLinks(undefined, { node: opens.about }, { by: opens.from ?? by ?? "", auto: !!opens.from }, now) ?? [] } : {}),
            ...(opens?.from ? { from: opens.from } : {}),
          };
          const agent = !next.turns.length && typeof t.agent === "string" ? t.agent.trim() : "";
          if (agent) next.agent = agent;
          // Chosen by its first turn, and again by a person's turn whenever no
          // earlier turn is still live and no guaranteed timed cache is warm
          // for this turn's model (different model, non-timed model, or expired
          // timer). Wakes always keep it.
          const inFlight = next.turns.some((r) => !r.status && deps.liveState(r.workflow, r.runId) !== undefined);
          const open = !next.turns.length || (!t.wake && !inFlight && !isTimedCacheWarm(next, t.model, nowMs));
          const effort = open ? conversationEffort(t.reasoning) : undefined;
          if (effort) next.reasoning = effort;
          next.turns.push({ runId: t.runId, workflow: t.workflow, at: now, ...(by ? { by } : {}), ...(t.wake ? { wake: true as const } : {}) });
          if (!t.wake) {
            next.lastUserAt = now;
            delete next.asking;
          }
          if (!t.wake && typeof t.prompt === "string") {
            const key = `${t.workflow}/${t.runId}`;
            if (launchedPrompts.size >= TURN_CACHE_MAX) launchedPrompts.delete(launchedPrompts.keys().next().value!);
            launchedPrompts.set(key, t.prompt);
          }
          next.updatedAt = now;
          if (!next.title && !next.renamed && !t.wake) next.title = titleOf(t.prompt);
          if (!next.viewers.includes(by ?? "")) next.viewers.push(by ?? "");
          return next;
        },
        // Who wrote it has read it; the reply is what is new to them.
        () => (t.wake ? [] : [by ?? ""]),
      );
      return { ...(rec?.reasoning ? { reasoning: rec.reasoning } : {}), ...(rec?.agent ? { agent: rec.agent } : {}) };
    },

    async ended(id, runId, status) {
      // The jobs it started and its terminal output, read from its log before
      // the lock (a record from before jobs were kept reads every turn's).
      const before = await readRecord(id);
      const turn = before?.turns.find((r) => r.runId === runId);
      const runs = localRuns(deps.store);
      let jobs: TurnJob[] = [];
      let turnOutput: unknown;
      type CacheUpdate = { clear: true } | { model: string; at: string; ttlMs?: number };
      let cacheUpdate: CacheUpdate | undefined;
      if (turn) {
        const turnEvents = await runs.getRunEvents(turn.workflow, turn.runId).catch(() => [] as RunEvent[]);
        jobs = before!.jobs ? turnJobs(turnEvents) : await jobsOfTurns(before!.turns);
        const startEv = turnEvents.find((e) => e.type === "run.start");
        const wakeMark = startEv?.["wake"] as WakeMark | undefined;
        if (wakeMark) {
          for (const w of [wakeMark, ...(wakeMark.also ?? [])]) {
            if (!w.peer && !w.proposal && w.job) jobs.push({ job: w.job, runId: w.runId });
          }
        }
        if (status === "success") {
          const endEv = turnEvents.find((e) => e.type === "run.end");
          turnOutput = endEv ? endEv["output"] : (await runs.getRunSummary(turn.workflow, turn.runId).catch(() => null))?.output;
        }
        // Only advance cache state when a non-ACP, non-scripted turn committed
        // a real model call to the session (failed/cancelled turns commit none).
        const sessionLines = await deps.sessions.turns(id).catch(() => [] as SessionTurn[]);
        const committed = sessionLines.filter((l) => l.runId === runId).at(-1);
        if (committed) {
          if (committed.provider === "acp") {
            cacheUpdate = { clear: true };
          } else if (committed.count > 0 && !committed.scripted && committed.provider && committed.model) {
            const provider = committed.provider;
            const modelId = committed.model.startsWith(`${provider}/`) ? committed.model.slice(provider.length + 1) : committed.model;
            const wf = await deps.getWorkflow(turn.workflow).catch(() => null);
            const ttlMs = promptCachePolicy(provider, modelId, flowCacheTtl(wf)).ttlMs;
            cacheUpdate = {
              model: `${provider}/${modelId}`,
              at: committed.cacheAt ?? committed.at,
              ...(ttlMs ? { ttlMs } : {}),
            };
          }
        }
      }
      await mutate(id, (rec) => {
        const turn = rec?.turns.find((r) => r.runId === runId);
        if (!rec || !turn) return false;
        const now = new Date().toISOString();
        turn.status = status;
        rec.updatedAt = now;
        rec.jobs = withJobs(rec.jobs ?? [], [jobs]);
        if (cacheUpdate) {
          if ("clear" in cacheUpdate) {
            delete rec.cacheModel;
            delete rec.cacheAt;
            delete rec.cacheTtlMs;
          } else {
            rec.cacheModel = cacheUpdate.model;
            rec.cacheAt = cacheUpdate.at;
            if (cacheUpdate.ttlMs) rec.cacheTtlMs = cacheUpdate.ttlMs;
            else delete rec.cacheTtlMs;
          }
        }
        if (status === "success" && turnOutput !== undefined) {
          const reply = replyOf(turnOutput);
          if (reply.ask) {
            rec.asking = { text: askLineOf(reply.ask), at: now, ...(reply.secret ? { secret: reply.secret } : {}) };
          } else if (!turn.wake) {
            delete rec.asking;
          }
          const deliv = deliverableOf(turnOutput, { runId, at: now });
          if (deliv) rec.deliverable = deliv;
        } else if (!turn.wake) {
          delete rec.asking;
        }
        return rec;
      });
    },

    async noteJob(id, job) {
      await mutate(id, (rec) => {
        if (!rec) return false;
        const next = withJobs(rec.jobs ?? [], [[{ job, runId: "" }]]);
        if (rec.jobs && next.length === rec.jobs.length && next.every((j, i) => j === rec.jobs![i])) return false;
        rec.jobs = next;
        return rec;
      });
    },

    async touch(id) {
      await mutate(id, (rec) => (rec ? rec : false));
    },

    record: conversationRecords(deps.dataDir).record,

    delivered: deliveredBy,

    async changed(since, asOf) {
      const from = since === undefined ? undefined : new Date(since).toISOString();
      await ensureBuilt();
      await ensureLogged();
      const days = (await readdir(changesDir).catch(() => [] as string[])).filter((n) => n.endsWith(".log") && (!from || n.slice(0, 10) >= from.slice(0, 10)));
      const ids = new Set<string>();
      for (const n of days) {
        // The last piece is an append still being written, or nothing.
        for (const line of (await readFile(join(changesDir, n), "utf-8").catch(() => "")).split("\n").slice(0, -1)) if (line) ids.add(decodeURIComponent(line));
      }
      const now = await Promise.all([...ids].map(readRecord));
      const records = asOf ? await Promise.all(now.map((r) => r && recordAsOf(r, asOf))) : now;
      return records
        .filter((r): r is ConversationRecord => !!r && (!from || r.updatedAt >= from))
        .map(factsOf)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },

    async list(q, by) {
      await ensureBuilt();
      const words = (q.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const cursor = (e: ConversationEntry) => `${e.updatedAt}|${e.id}`;
      let found: ConversationEntry[];
      let isTeam = new Set<string>();
      if (by.app) {
        found = (await appRows(by.app, by.actor ?? "")).filter(
          (e) => words.every((w) => e.title.toLowerCase().includes(w)) && (!q.about || nodesOf(e.about).includes(q.about)),
        );
      } else if (by.everyone) {
        // An admin's Everyone: each conversation once, whoever's, archived
        // or not; the words may also name who started it, or its host.
        found = (await everyRow()).filter((e) => {
          const text = `${e.title} ${e.startedBy ?? ownerOf(e.id) ?? ""} ${hostOfSession(e.id) ?? ""}`.toLowerCase();
          return words.every((w) => text.includes(w)) && (!q.about || nodesOf(e.about).includes(q.about));
        });
      } else {
        const idx = await readJson<{ conversations: Record<string, ConversationEntry> }>(viewerFile(keyOf(by)));
        // The shared ones that are not the viewer's yet: listed for everyone.
        const mine = idx?.conversations ?? {};
        const team: ConversationEntry[] = q.archived && !q.about ? [] : Object.values(await readShared()).filter((e) => !mine[e.id]);
        isTeam = new Set(team.map((e) => e.id));
        found = [...Object.values(mine), ...team]
          // The ones about a node, archived or not: a lookup, not the inbox.
          .filter((e) => (q.about ? nodesOf(e.about).includes(q.about) : q.archived ? e.archived : !e.archived))
          .filter((e) => words.every((w) => e.title.toLowerCase().includes(w)));
      }
      // Before the page is cut: a page of the newest would be later ones.
      if (q.asOf) found = await rowsAsOf(found, q.asOf);
      const rows = found.sort((a, b) => cursor(b).localeCompare(cursor(a))).filter((e) => !q.before || cursor(e) < q.before);
      const limit = Math.min(CONVERSATION_LIST_MAX, Math.max(1, q.limit ?? CONVERSATION_LIST_DEFAULT));
      const page = rows.slice(0, limit);
      for (const e of page) if (!e.jobs) backfillJobs(e.id);
      const conversations = await Promise.all(
        page.map(async (e) =>
          withJobBriefs(
            by.everyone ? everyoneItem(e, q.asOf) : isTeam.has(e.id) ? { ...itemOf(e, q.asOf), unread: false, team: true as const } : itemOf(e, q.asOf),
            e.jobs,
            e.lastUserAt,
          ),
        ),
      );
      return { conversations, ...(rows.length > limit ? { next: cursor(page[page.length - 1]!) } : {}) };
    },

    async get(q, by) {
      let rec = await recordOf(q.session);
      if (!rec || !canRead(rec, by)) return null;
      const asOf = q.asOf;
      if (asOf) rec = await recordAsOf(rec, asOf);
      if (!rec) return null;
      if (q.wait && q.wait > 0 && !asOf) {
        const since = q.since ?? rec.rev;
        const deadline = Date.now() + Math.min(CONVERSATION_WAIT_MAX_MS, q.wait);
        while ((revs.get(q.session) ?? rec.rev) === since && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
        rec = (await readRecord(q.session)) ?? rec;
      }
      // As of a time it is only read: its reader is not made a viewer.
      const conversation = asOf ? itemOf(factsOf(rec), asOf) : await entryOf(rec, by);
      const limit = Math.min(CONVERSATION_TURNS_MAX, Math.max(1, q.limit ?? CONVERSATION_TURNS_DEFAULT));
      const end = Math.max(0, Math.min(rec.turns.length, q.before ?? rec.turns.length));
      const start = Math.max(0, end - limit);
      const page = rec.turns.slice(start, end);
      const reads: Array<Omit<ConversationTurn, "turn" | "proposals">> = [];
      for (let i = page.length - 1; i >= 0; i--) reads.unshift(await readTurn(page[i]!));
      if (asOf) {
        const then = new Set(await jobsBefore([...new Set(reads.flatMap((r) => r.jobs.map((j) => j.job)))], asOf));
        reads.forEach((r, i) => (reads[i] = { ...r, jobs: r.jobs.filter((j) => then.has(j.job)) }));
      }
      const runIds = new Set(page.map((t) => t.runId));
      const jobs = [...new Set(reads.flatMap((r) => r.jobs.map((j) => j.job)))];
      // This page's runs' proposals, and those of the jobs its turns started
      // (a `builder` job's): every card made IN this conversation, whoever's
      // ask made it, for whoever may read it — a card waiting in a thread its
      // reader cannot see is one nobody decides (2026-11-22: Evan's card in
      // Tom's shared conversation showed to neither). Not the lists' rule
      // (`visibleTo`, a person's own threads): this is where it was made.
      // Who may DECIDE it is the decision's rule (`decideProposal`); the card
      // says so (`proposal/get`'s `viewer.decides`). `turnOf` keeps a job's
      // card made in another conversation out.
      const root = proposalsRoot(deps.dataDir);
      const [own, ofJobs] = await Promise.all([
        listProposals(root, { runId: [...runIds] }).catch(() => []),
        jobs.length ? listProposals(root, { job: jobs }).catch(() => []) : Promise.resolve([]),
      ]);
      // Each on the turn whose run made it, else on the turn that started
      // (or continued) the job run that made it, under that job's card. A
      // proposal shows only where it was made (ruled 11-02): a job's other
      // run counts as here only when its thread is this conversation.
      const turnOf = (p: Proposal): number | undefined => {
        const mine = page.findIndex((t) => t.runId === p.by.runId);
        if (mine >= 0) return mine;
        const started = reads.findIndex((r) => r.jobs.some((j) => j.runId === p.by.runId));
        if (started >= 0) return started;
        if (!p.by.job || p.by.conversation !== rec!.id) return undefined;
        const holding = reads.flatMap((r, i) => (r.jobs.some((j) => j.job === p.by.job) ? [i] : []));
        return holding.filter((i) => page[i]!.at <= p.createdAt).pop() ?? holding[0];
      };
      const byTurn = new Map<number, Proposal[]>();
      const seen = new Set<string>();
      for (const p of [...own, ...ofJobs].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))) {
        if (seen.has(p.id) || pastCut(asOf, p.createdAt)) continue;
        seen.add(p.id);
        const i = turnOf(p);
        if (i !== undefined) byTurn.set(i, [...(byTurn.get(i) ?? []), p]);
      }
      const turns: ConversationTurn[] = [];
      for (let i = page.length - 1; i >= 0; i--) {
        turns.push({ turn: start + i, ...reads[i]!, proposals: (byTurn.get(i) ?? []).map(briefOf) });
      }
      const about = liveLinks(rec.about);
      const rawJobs = [
        ...new Set([
          ...(rec.jobs ?? []),
          ...reads.flatMap((r) => [...r.jobs.map((j) => j.job), ...(r.delivered ?? []).map((d) => d.job)]),
        ]),
      ];
      const conversationJobs = asOf ? await jobsBefore(rawJobs, asOf) : rawJobs;
      return {
        conversation,
        ...(about.length ? { about } : {}),
        participants: [...new Set(rec.turns.map((t) => t.by).filter((b): b is string => !!b))],
        ...(conversationJobs.length ? { jobs: conversationJobs } : {}),
        turns,
        ...(start > 0 ? { next: start } : {}),
        rev: rec.rev,
      };
    },

    async link(q, by) {
      const rec = await recordOf(q.session);
      if (!rec || (by.viewer && !canRead(rec, by.viewer))) throw notFound(q.session);
      const out = await mutate(q.session, (r) => {
        const about = r && changeLinks(r.about, q, by);
        if (!r || !about) return false;
        r.about = about;
        return r;
      });
      return liveLinks(out?.about);
    },

    async update(q, by) {
      if (by.everyone) throw new Error("an admin's read of every conversation changes none: a title, a share, archived and seen are its people's");
      let rec = await recordOf(q.session);
      if (!rec || !canRead(rec, by)) throw notFound(q.session);
      if (isAppConversation(rec.id)) throw new Error("a chat in an app is that app's: it has no title, share, archived or seen to change here");
      if (q.title !== undefined || q.shared !== undefined) {
        const title = q.title?.replace(/\s+/g, " ").trim();
        if (title !== undefined && title.length > RENAME_MAX) throw new Error(`a title is at most ${RENAME_MAX} characters`);
        const first = title === "" ? titleOf(await firstPrompt(rec.turns.find((t) => !t.wake))) : undefined;
        rec =
          (await mutate(q.session, (r) => {
            if (!r) return false;
            if (title) Object.assign(r, { title, renamed: true });
            else if (title === "") {
              r.title = first ?? "";
              delete r.renamed;
            }
            if (q.shared === true) r.shared = true;
            if (q.shared === false) delete r.shared;
            return r;
          })) ?? rec;
      }
      const item = await entryOf(rec, by);
      if (q.archived === undefined && q.seen === undefined) return item;
      const key = keyOf(by);
      return withLock(viewerFile(key), async () => {
        const idx = (await readJson<{ conversations: Record<string, ConversationEntry> }>(viewerFile(key))) ?? { conversations: {} };
        const e: ConversationEntry = { ...(idx.conversations[rec!.id] ?? factsOf(rec!)) };
        if (q.archived === true) e.archived = true;
        if (q.archived === false) delete e.archived;
        if (q.seen === true) e.seenAt = new Date().toISOString();
        if (q.seen === false) delete e.seenAt;
        idx.conversations[rec!.id] = e;
        await writeJson(viewerFile(key), idx);
        return itemOf(e);
      });
    },

    async fork(q, by) {
      const src = await recordOf(q.session);
      if (!src || !canRead(src, by)) throw notFound(q.session);
      const mine = by.actor && !idProblem(`${by.actor}/x`) ? `${by.actor}/` : "";
      const id = q.id ?? `${mine}${randomBytes(6).toString("hex")}`;
      const problem = idProblem(id);
      if (problem) throw new Error(`conversation id "${id}" ${problem}`);
      if (outsideConversations(id) || isAppConversation(id)) throw new Error(`conversation id "${id}" is in a namespace a person's conversations never use`);
      if (by.person && !isOwn(id, by.actor)) throw new Error(`a person's fork is named under their own id ("${by.actor}/…")`);
      if ((await deps.sessions.turns(id)).length || (await readRecord(id))) throw new Error(`conversation "${id}" already exists`);
      const thread = await deps.sessions.load(q.session);
      if (!thread?.turns.length) throw new Error(`conversation "${q.session}" has no finished turn to fork yet`);
      // The messages copied turn by turn, so each line is the source's: the
      // agent replays the same thread, and the history reads the same runs.
      for (const t of thread.turns) {
        const { turn: _turn, at: _at, offset, count, ...record } = t;
        await deps.sessions.appendTurn(id, { system: thread.system, messages: thread.messages.slice(offset, offset + count), record });
      }
      const key = keyOf(by);
      const now = new Date().toISOString();
      // Preserve the source's actual cache clock rather than resetting to `now`
      // (a legacy source without `cacheAt` anchors to its `updatedAt`).
      const srcCacheAt = src.cacheAt ?? (src.cacheTtlMs ? src.updatedAt : undefined);
      const rec = await mutate(
        id,
        () => ({
          id,
          title: src.title,
          ...(src.renamed ? { renamed: true as const } : {}),
          createdAt: now,
          updatedAt: now,
          rev: 0,
          forkedFrom: src.id,
          viewers: [key],
          turns: src.turns.filter((t) => t.status),
          ...(src.jobs ? { jobs: src.jobs } : {}),
          ...(src.reasoning ? { reasoning: src.reasoning } : {}),
          ...(src.cacheModel ? { cacheModel: src.cacheModel } : {}),
          ...(srcCacheAt ? { cacheAt: srcCacheAt } : {}),
          ...(src.cacheTtlMs ? { cacheTtlMs: src.cacheTtlMs } : {}),
        }),
        () => [key],
      );
      // The copy is the forker's own (an admin's from Everyone too): their row.
      const { everyone: _everyone, ...own } = by;
      return entryOf(rec!, own);
    },
  };
}
