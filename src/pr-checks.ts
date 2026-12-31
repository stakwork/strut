/**
 * A job's pull request fails its checks: strut sends the job a turn to fix
 * it (plans/pr-checks.md), as Hive does for the jobs it hosts (hive
 * `src/services/strut-jobs/check-failures.ts`).
 *
 * What a job delivered is already its artifacts: a pull request is one of
 * `kind: "pull_request"`, with the run that last reported it, and that run's
 * `run.start` says who ran it and which conversation its end woke. A pass
 * looks at the jobs used in the last `PR_WATCH_MS`, newest first (the
 * `.used` index), reads each such pull request as that run's person
 * (`git/pull-request-status`, whichever forge holds it: their token for
 * its host), and once every check has finished and one failed,
 * launches one turn of the job — the PR card's Fix, made by the server —
 * naming the conversation, so its end wakes it (src/wake.ts).
 *
 * - **Once per failure:** a failure is its failed checks, done at the last
 *   one's `finishedAt`. It is already in hand once a turn of the job has
 *   started since then with the fix's words: strut's own (`JobRecord.prFixes`,
 *   taken before the launch, given back when the launch is refused) or a
 *   person's Fix on the card, the same words. A re-run that fails, or a
 *   pushed fix that fails, is a new failure (peel#614, 2026-11-26: the one
 *   wake repeated a Fix click, then the re-run's real failure got none).
 * - **At most `PR_FIXES_MAX` a pull request:** a fix that keeps failing
 *   stops there, and the next is a person's click on the card.
 * - **One turn per job:** two failing pull requests are named in one turn.
 * - **Never beside a live turn:** a job with a run in flight is passed
 *   over, and the next pass is the retry.
 * - Merged, closed, still running or all passed: no turn. The state of each
 *   is in the pass's answer (`states`), and the step keeps a merged or closed
 *   one on the job's artifact in the graph: what tells a reader whether the
 *   work landed.
 *
 * What it read is also told to `note`, which keeps a failed check as an
 * error of the pull request, and the fix turn that turned it green
 * (src/graph/errors.ts). Whose commit failed or passed is read in the job's
 * own checkout (`madeAt`), never guessed from when it was pushed. Only what
 * the pass reads: a pull request past `PR_FIXES_MAX`, or on a job not used
 * in a week, tells nothing more.
 *
 * Strut's half is what acts as a person. When to look is a caller's: the
 * `job/pr-checks` step, which strut-github's schedule runs (later its
 * webhook too, with the pull request's URL). The step takes no person and no
 * text, so a caller can only make strut look sooner.
 */

import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { pullRequestAt } from "./git-hosts.js";
import type { ChecksRead } from "./graph/errors.js";
import { editPrFixes, jobRoot, jobsByUse, readJobRecord, turnOf, type JobRecord, type PrFix } from "./jobs.js";
import type { PullRequestStatus as PrStatus } from "./steps/lib/git/_forge.js";

/** How long after its last use a job's pull requests are still read. */
export const PR_WATCH_MS = 7 * 24 * 60 * 60 * 1000;

/** Automatic fixes one pull request gets, at most. */
export const PR_FIXES_MAX = 3;

/** The turn's second line: for the agent, and for whoever reads the thread. */
export const STRUT_SENT = "Strut sent this when the checks finished. The person didn't type it.";

/** Max excerpt lines included in a CI-failure wake prompt per failed check. */
export const WAKE_EXCERPT_MAX_LINES = 60;
/** Max UTF-8 bytes for the excerpt included in a CI-failure wake prompt per failed check. */
export const WAKE_EXCERPT_MAX_BYTES = 4096;
/** Max UTF-8 bytes for the entire failure summary section across failed checks. */
export const WAKE_SUMMARY_MAX_BYTES = 8192;

export interface PrRef {
  /** Its page, `https://<host>/<repo>/pull/<n>` on github.com. */
  url: string;
  /** `owner/name` (a GitLab group's path). */
  repo: string;
  number: number;
}

/** The pull request an artifact is: `kind: "pull_request"` with a pull
 *  request's link on any forge (`pullRequestAt`) — its `url`, or a `url` in
 *  its content — else null. The Jamie card's `prOf`. */
export function prOf(a: { kind?: string; url?: string; content?: unknown }): PrRef | null {
  if (a.kind !== "pull_request") return null;
  let content = a.content;
  if (typeof content === "string") {
    try {
      content = JSON.parse(content);
    } catch {
      // a bare link, or words
    }
  }
  const inContent = (content as { url?: unknown } | null | undefined)?.url;
  const url = a.url ?? (typeof inContent === "string" ? inContent : typeof a.content === "string" ? a.content : "");
  return pullRequestAt(url);
}

export type PrOutcome = "over" | "running" | "clean" | "failed";

/** What a pull request's state asks for: nothing once it is merged or
 *  closed, while a check runs, or when none failed. */
export function outcomeOf(s: Pick<PrStatus, "state" | "counts">): PrOutcome {
  if (s.state === "merged" || s.state === "closed") return "over";
  if (s.counts.running > 0) return "running";
  return s.counts.failed > 0 ? "failed" : "clean";
}

/** When the failure was done (ms): the last of its failed checks to finish.
 *  Undefined when one has no time. */
export function failedAt(s: Pick<PrStatus, "checks">): number | undefined {
  let at: number | undefined;
  for (const c of s.checks) {
    if (c.status !== "failed") continue;
    const t = Date.parse(c.finishedAt ?? "");
    if (Number.isNaN(t)) return undefined;
    at = Math.max(at ?? 0, t);
  }
  return at;
}

/** How many automatic fixes a mark counts: one from before `count`. */
const fixesIn = (fix: PrFix | undefined) => (fix ? (fix.count ?? 1) : 0);

/** Strut's own fix was for this failure: sent since it was done (or it
 *  has no time, as a mark from before failures did). */
const fixedSince = (fix: PrFix | undefined, since: number | undefined) => !!fix && (since === undefined || Date.parse(fix.at) >= since);

/** How a fix turn's words for this pull request begin, whichever checks failed. */
const fixWords = (s: Pick<PrStatus, "repo" | "number">) => `The checks on ${s.repo}#${s.number} failed: `;

/** The fix turn's words for one pull request: the Jamie card's `fixPrompt`. */
export function checksFixPrompt(s: Pick<PrStatus, "repo" | "number" | "head" | "checks">): string {
  const failed = s.checks.filter((c) => c.status === "failed").map((c) => c.name);
  return `${fixWords(s)}${failed.join(", ")}. Find out why, fix it, and push the fix to ${s.head} — the same pull request.`;
}

const WAKE_STEP = /^##\[group\]Run (.+)$/;

function truncateUtf8(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  const ellipsis = maxBytes > 3 ? "..." : "";
  const limit = maxBytes - ellipsis.length;
  let out = "";
  let used = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > limit) break;
    out += ch;
    used += b;
  }
  return out + ellipsis;
}

function capExcerpt(raw: string, maxLines = WAKE_EXCERPT_MAX_LINES, maxBytes = WAKE_EXCERPT_MAX_BYTES): { step?: string; excerpt: string } {
  const trimmed = raw.replace(/\r?\n$/, "");
  if (!trimmed) return { excerpt: "" };
  const lines = trimmed.split(/\r?\n/);
  const err = lines.findIndex((l) => l.includes("##[error]"));
  const stop = err >= 0 ? err + 1 : lines.length;
  let step: string | undefined;
  let stepIdx = -1;
  for (let i = (err >= 0 ? err : lines.length) - 1; i >= 0; i--) {
    const m = WAKE_STEP.exec(lines[i]!);
    if (m) {
      step = m[1]!.trim() || undefined;
      stepIdx = i;
      break;
    }
  }
  let from = Math.max(0, stop - maxLines);
  if (err >= 0 && stepIdx > from) from = stepIdx;
  const tail = lines.slice(from, stop);
  const kept: string[] = [];
  let bytes = 0;
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8");
    const sep = kept.length ? 1 : 0;
    if (bytes + sep + lineBytes <= maxBytes) {
      kept.push(line);
      bytes += sep + lineBytes;
    } else if (!kept.length) {
      kept.push(truncateUtf8(line, maxBytes));
      break;
    } else {
      break;
    }
  }
  return { ...(step ? { step } : {}), excerpt: kept.reverse().join("\n") };
}

/** Compact failing-step summary for a PR's failed checks that have logs:
 *  failing check name, failing step (when known), saved log path, and a
 *  first-error excerpt capped to WAKE_EXCERPT_MAX_LINES / WAKE_EXCERPT_MAX_BYTES.
 *  Empty when no failed check carries a log. */
export function formatFailureSummary(s: Pick<PrStatus, "checks">): string {
  const withLogs = s.checks.filter((c) => c.status === "failed" && c.log);
  if (!withLogs.length) return "";
  const blocks: string[] = [];
  let usedBytes = 0;
  for (let i = 0; i < withLogs.length; i++) {
    const c = withLogs[i]!;
    const log = c.log!;
    const { step: inferredStep, excerpt } = capExcerpt(log.end);
    const step = log.step || inferredStep;
    const meta = [
      `Failed check: ${c.name}`,
      ...(step ? [`Failing step: ${step}`] : []),
      `Log: ${log.path} (${log.lines} lines)`,
    ].join("\n");
    const full = excerpt ? `${meta}\n\`\`\`\n${excerpt}\n\`\`\`` : meta;
    const sep = blocks.length ? 2 : 0;
    const fullBytes = Buffer.byteLength(full, "utf8");
    if (blocks.length === 0 || usedBytes + sep + fullBytes <= WAKE_SUMMARY_MAX_BYTES) {
      blocks.push(full);
      usedBytes += sep + fullBytes;
    } else {
      const metaBytes = Buffer.byteLength(meta, "utf8");
      if (usedBytes + sep + metaBytes <= WAKE_SUMMARY_MAX_BYTES) {
        blocks.push(meta);
        usedBytes += sep + metaBytes;
      } else {
        const rest = withLogs.length - i;
        blocks.push(`(${rest} more failed check${rest === 1 ? "" : "s"} omitted; inspect their saved logs)`);
        break;
      }
    }
  }
  return blocks.join("\n\n");
}

/** Full wake prompt for one or more failed PRs: the card's Fix line first
 *  (so `inHand` and `made` still match), any compact failing-step summaries,
 *  and `STRUT_SENT`. Identical to `[...checksFixPrompt, STRUT_SENT].join("\n")`
 *  when no failed check carries a log. */
export function checksWakePrompt(statuses: ReadonlyArray<Pick<PrStatus, "repo" | "number" | "head" | "checks">>): string {
  const parts = statuses.map((s) => {
    const head = checksFixPrompt(s);
    const summary = formatFailureSummary(s);
    return summary ? `${head}\n\n${summary}` : head;
  });
  return [...parts, STRUT_SENT].join("\n");
}

/** What git's own log says of a commit made here: `commit`, `commit (amend)`,
 *  one picked. Fetched, pulled, checked out or reset to, it was made
 *  somewhere else; rebased, it is an old change on what others made. */
const MADE = /^(?:commit|cherry-pick(?!: fast-forward)|revert|am)\b/;

/** Does this commit change something of its own? Not an empty one (it only
 *  runs the checks again), nor a merge: what came in with it may be what
 *  broke the checks, or mended them. Read from the objects git wrote for it
 *  in this repository, no process started: a job's checkout, its git config
 *  too, is an agent's to write. */
async function changes(objects: string, sha: string): Promise<boolean> {
  const path = (id: string) => join(objects, id.slice(0, 2), id.slice(2));
  const commit = async (id: string) => {
    const text = await readFile(path(id)).then((raw) => inflateSync(raw, { maxOutputLength: 1 << 20 }).toString("latin1")).catch(() => "");
    const tree = /^commit \d+\0tree ([0-9a-f]+)\n/.exec(text)?.[1];
    return tree ? { tree, parents: [...text.split("\n\n")[0]!.matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1]!) } : undefined;
  };
  const made = await commit(sha);
  if (made?.parents.length !== 1) return false;
  const before = await commit(made.parents[0]!);
  // One that came with the checkout is in a pack, and so is its tree: a tree written since is another.
  return before ? before.tree !== made.tree : access(path(made.tree)).then(() => true, () => false);
}

/** When one of these checkouts made a commit that changes something (epoch
 *  seconds): the line its log of HEAD has for it. Undefined when none did, or
 *  the log is gone. */
export async function madeAt(dirs: readonly string[], sha: string): Promise<number | undefined> {
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return undefined;
  const read = (file: string) => readFile(file, "utf8").catch(() => "");
  for (const dir of dirs) {
    // A worktree's `.git` is a file that names its git directory, whose `commondir` holds the objects.
    const git = resolve(dir, /^gitdir: (.+)$/m.exec(await read(join(dir, ".git")))?.[1] ?? ".git");
    for (const line of (await read(join(git, "logs", "HEAD"))).split("\n")) {
      const [, to, at, did] = /^\S+ (\S+) .*> (\d+) \S+\t(.*)$/.exec(line) ?? [];
      if (to !== sha || !MADE.test(did!)) continue;
      const common = (await read(join(git, "commondir"))).trim();
      return (await changes(join(resolve(git, common), "objects"), sha)) ? Number(at) : undefined;
    }
  }
  return undefined;
}

/** Who ran a turn and where its end went: its `run.start`. */
export interface Reporter {
  /** The conversation its end woke: `startedBy.session`, else the launch's `conversation`. */
  conversation?: string;
  actor?: string;
  /** Nobody here knows them (`RunEvent.unknownActor`). */
  unknownActor?: true;
  principal?: string;
  /** Its `params.model`. */
  model?: string;
  /** Its `input.prompt`: what the turn was told. */
  prompt?: string;
  /** It is a trial's run (`RunTrial`): nothing it starts outlives it. */
  trial?: true;
}

export interface PrChecksDeps {
  dataDir: string;
  /** The job's current deliverables, each with the run that last reported
   *  it (`JobView.artifacts`). */
  artifacts(job: string): Promise<ReadonlyArray<{ id?: string; kind?: string; url?: string; content?: unknown; runId: string }>>;
  /** The `run.start` of one of the job's runs. */
  reporter(rec: JobRecord, runId: string): Promise<Reporter | undefined>;
  /** Read a pull request as the person whose turn delivered it:
   *  `git/pull-request-status`, the forge's step for its host. */
  read(pr: PrRef, who: Reporter): Promise<PrStatus>;
  /** Read a failing pull request with its failed checks' logs written to
   *  files (`git/pull-request-status { url, logs: true }`), called only when
   *  waking the job so passing/running PRs never download logs. */
  readLogs?(pr: PrRef, who: Reporter): Promise<PrStatus>;
  /** Whether a run of the job is in flight now. */
  busy(job: string): boolean;
  /** Launch the job's next turn, naming the conversation; its run id. */
  launch(o: { job: string; workflow: string; prompt: string; conversation: string; actor?: string; unknownActor?: true; principal?: string; model?: string }): Promise<string>;
  /** Keep what a read found: its failed checks, and what fixed them
   *  (src/graph/errors.ts `noteChecks`). Absent without a graph. */
  note?(read: ChecksRead): Promise<void>;
  now?(): number;
  warn?(message: string): void;
}

/** A pull request as a pass read it, by the job's artifact that is it: merged
 *  or closed, `job/pr-checks` keeps it on the artifact's node (`pr_state`);
 *  open (again, or another one in its place), it takes that away. */
export interface PrState {
  job: string;
  artifact: string;
  url: string;
  state: "open" | "merged" | "closed";
}

/** How many jobs a pass read a pull request of, how many it sent a turn, and
 *  the state each pull request is in. */
export interface PrChecksResult {
  jobs: number;
  sent: number;
  states?: PrState[];
}

/** `ctx.services.prChecks`: what the `job/pr-checks` step runs. */
export interface PrChecksCapability {
  /** One pass over the recent jobs; with `url`, that pull request alone. A
   *  call while a pass runs gets that pass's result and starts nothing. */
  check(o?: { url?: string }): Promise<PrChecksResult>;
}

export function createPrChecks(deps: PrChecksDeps): PrChecksCapability & { checkJob(rec: JobRecord, only?: string): Promise<{ read: boolean; sent: boolean; states: PrState[] }> } {
  const now = () => deps.now?.() ?? Date.now();
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  // A pull request that cannot be read is warned about once per process, not on every pass.
  const warned = new Set<string>();
  const warnOnce = (key: string, message: string) => {
    if (warned.has(key)) return;
    warned.add(key);
    warn(message);
  };

  async function checkJob(rec: JobRecord, only?: string): Promise<{ read: boolean; sent: boolean; states: PrState[] }> {
    const job = rec.name;
    const fixed = rec.prFixes ?? {};
    const prs: Array<{ pr: PrRef; id?: string; runId: string }> = [];
    for (const a of await deps.artifacts(job)) {
      const pr = prOf(a);
      if (!pr || fixesIn(fixed[pr.url]) >= PR_FIXES_MAX || (only && pr.url !== only) || prs.some((p) => p.pr.url === pr.url)) continue;
      prs.push({ pr, runId: a.runId, ...(a.id ? { id: a.id } : {}) });
    }

    /** A turn of the job started since the failure was done, told to fix
     *  it: strut's own, or a person's Fix on the card (the same words). */
    const inHand = async (status: PrStatus, since: number | undefined): Promise<boolean> => {
      if (fixedSince(fixed[status.url], since)) return true;
      if (since === undefined) return false;
      const words = checksFixPrompt(status);
      for (const r of rec.runs ?? []) {
        if (r.parentRunId || !(Date.parse(r.at) >= since)) continue;
        if ((await deps.reporter(rec, r.runId))?.prompt?.includes(words)) return true;
      }
      return false;
    };

    /** When a job made the commit these checks are of, and whether in a turn
     *  told to fix this pull request (strut's own, or a person's Fix on the
     *  card): the newest turn to have started by then, as a job runs one at
     *  a time. */
    const made = async (name: string, status: PrStatus): Promise<{ at: number; fixing: boolean } | undefined> => {
      const by = name === job ? rec : await readJobRecord(jobRoot(deps.dataDir, name));
      const at = await madeAt(Object.keys(by?.repos ?? {}), status.headSha);
      if (!by || at === undefined) return undefined;
      const turn = turnOf(by.runs?.filter((r) => Date.parse(r.at) < (at + 1) * 1000));
      return { at, fixing: !!turn && !!(await deps.reporter(by, turn.runId))?.prompt?.includes(fixWords(status)) };
    };

    let didRead = false;
    const states: PrState[] = [];
    const failed: Array<{ pr: PrRef; status: PrStatus; url: string; since: number | undefined; who: Reporter & { conversation: string } }> = [];
    for (const { pr, id, runId } of prs) {
      const who = await deps.reporter(rec, runId);
      // Nowhere for the reply to land: the person fixes it from the card.
      if (!who?.conversation) continue;
      let status: PrStatus;
      try {
        status = await deps.read(pr, who);
      } catch (err) {
        warnOnce(`${job} ${pr.url}`, `[pr-checks] job ${job}: ${pr.url} not read for ${who.principal ?? "nobody"}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      didRead = true;
      if (id && !who.trial) {
        states.push({ job, artifact: id, url: pr.url, state: status.state === "merged" || status.state === "closed" ? status.state : "open" });
        await deps.note?.({ job, artifact: id, status, made: (name) => made(name, status) }).catch((err) => warnOnce(`note ${job} ${pr.url}`, `[pr-checks] job ${job}: the checks of ${pr.url} were not kept: ${err instanceof Error ? err.message : String(err)}`));
      }
      if (outcomeOf(status) !== "failed") continue;
      const since = failedAt(status);
      if (!(await inHand(status, since))) failed.push({ pr, status, url: pr.url, since, who: { ...who, conversation: who.conversation } });
    }
    if (!failed.length || deps.busy(job)) return { read: didRead, sent: false, states };

    // The fix, taken under the record's lock before the launch: a pass and
    // a webhook's call beside it send one turn.
    const root = jobRoot(deps.dataDir, job);
    const at = new Date(now()).toISOString();
    const before = new Map<string, PrFix | undefined>();
    const taken =
      (await editPrFixes(root, (fixes) =>
        failed.filter((f) => {
          const fix = fixes[f.url];
          if (fixesIn(fix) >= PR_FIXES_MAX || fixedSince(fix, f.since)) return false;
          before.set(f.url, fix);
          fixes[f.url] = { at, count: fixesIn(fix) + 1 };
          return true;
        }),
      )) ?? [];
    if (!taken.length) return { read: didRead, sent: false, states };

    const withLogs = deps.readLogs
      ? await Promise.all(
          taken.map(async (t) => {
            const hasLog = t.status.checks.some((c) => c.status === "failed" && (c.log || c.logError));
            if (hasLog) return t.status;
            try {
              return await deps.readLogs!(t.pr, t.who);
            } catch {
              return t.status;
            }
          }),
        )
      : taken.map((t) => t.status);

    const lead = taken[0]!.who;
    const prompt = checksWakePrompt(withLogs);
    try {
      const runId = await deps.launch({
        job,
        workflow: turnOf(rec.runs)?.workflow ?? "job",
        prompt,
        conversation: lead.conversation,
        ...(lead.actor ? { actor: lead.actor } : {}),
        ...(lead.unknownActor ? { unknownActor: true } : {}),
        ...(lead.principal ? { principal: lead.principal } : {}),
        ...(lead.model ? { model: lead.model } : {}),
      });
      await editPrFixes(root, (fixes) => {
        for (const t of taken) if (fixes[t.url]) fixes[t.url] = { ...fixes[t.url]!, runId };
      });
      return { read: didRead, sent: true, states };
    } catch (err) {
      // Refused (strut could not launch it): given back, so the next pass tries again.
      await editPrFixes(root, (fixes) => {
        for (const t of taken) {
          const was = before.get(t.url);
          if (was) fixes[t.url] = was;
          else delete fixes[t.url];
        }
      });
      warn(`[pr-checks] job ${job}: the fix turn was not launched: ${err instanceof Error ? err.message : String(err)}`);
      return { read: didRead, sent: false, states };
    }
  }

  async function pass(only?: string): Promise<PrChecksResult> {
    const since = now() - PR_WATCH_MS;
    const out: PrChecksResult = { jobs: 0, sent: 0 };
    for await (const rec of jobsByUse(deps.dataDir)) {
      if ((Date.parse(rec.usedAt) || 0) < since) break;
      if (!rec.runs?.length) continue;
      try {
        const r = await checkJob(rec, only);
        if (r.read) out.jobs++;
        if (r.sent) out.sent++;
        if (r.states.length) out.states = [...(out.states ?? []), ...r.states];
      } catch (err) {
        warn(`[pr-checks] job ${rec.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  }

  let running: Promise<PrChecksResult> | undefined;
  return {
    checkJob,
    check(o = {}) {
      if (running) return running;
      let only: string | undefined;
      if (o.url !== undefined) {
        only = prOf({ kind: "pull_request", url: o.url })?.url;
        if (!only) return Promise.reject(new Error(`job/pr-checks: "${o.url}" is not a pull request's URL`));
      }
      running = pass(only).finally(() => {
        running = undefined;
      });
      return running;
    },
  };
}
