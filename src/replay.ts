/**
 * A test's REPLAY, end to end (plans/job-evals.md item 2): one past request
 * run again in its clean room (src/sample.ts), as a whole work.
 *
 * - **Its own person.** Before the first run a new test person is made
 *   (src/tests.ts `replayPerson`), and every run of the replay is theirs:
 *   what it makes is under them, and Recent Work, keyed by person and
 *   replay, starts empty. The starter's rights reach it through the run's
 *   PRINCIPAL alone — the starter is the principal of the replay's runs,
 *   which every run it starts inherits and which ends with them. The
 *   replay spends the test's budget (`budgetJob`), its jobs too.
 * - **Its jobs run.** `job/start` and `job/continue` start the replay's own
 *   jobs for real, and a job's end wakes the conversation inside the replay
 *   (job/_shared.ts `launchOnce`, createStrut's launcher and wake). A job
 *   that asks the person is answered by the STAND-IN, "go with your
 *   defaults", and a proposal is declined, "not applied in a test": both
 *   noted for the judge (`notesOf`).
 * - **Done when its work is.** The request's turn, the jobs it started, the
 *   wake turns, the stand-in's answers: every run of its work (src/work.ts)
 *   ended and nothing more on its way.
 * - **Its deliverable.** The last job's artifacts and what it held — its
 *   pushes and pull requests, never sent (git/push, git/pull-request) — the
 *   last turn's reply, and the stand-in's notes.
 * - **The leak check** reads every run of the work, not only the first.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunAttachment, RunResult, RunTrial, SampleScope } from "./core.js";
import { JOB_WORKFLOWS, jobRoot } from "./jobs.js";
import { leaksIn, notesOf, type SampleNote } from "./sample.js";
import type { RunStore } from "./store.js";
import { replyOf } from "./wake.js";
import { deliveredOf, membersOf, workDone, type RunRef } from "./work.js";

/** How long a replay may run before it is given up on: its person's test lasts as long. */
export const REPLAY_MAX_MS = 4 * 60 * 60_000;
const POLL_MS = 1000;

/** What a held `git/push` or `git/pull-request` would have sent, or a held
 *  publish over a workflow, step or app the replay did not make
 *  (src/sample.ts), as its record says (the diff, YAML or code stays in `file`). */
export interface HeldRecord {
  kind: "push" | "pull-request" | "publish";
  /** A publish's: what it would have changed, and its name. */
  what?: string;
  name?: string;
  file: string;
  branch?: string;
  sha?: string;
  message?: string;
  url?: string;
  head?: string;
  base?: string;
  title?: string;
  body?: string;
}

/** A replay's final deliverable: what the judge compares. */
export interface ReplayDeliverable {
  /** The last turn's reply to the person. */
  text?: string;
  /** The last job the replay started, when it started one. */
  job?: string;
  /** What that job's last turn declared it delivered. */
  artifacts: Array<{ title?: string; kind?: string; path?: string; url?: string; peer?: string; app?: string }>;
  /** What that job pushed and the pull requests it opened, held. */
  held: HeldRecord[];
  /** The stand-in's answers and the proposals it declined. */
  notes: SampleNote[];
}

export interface ReplayResult {
  /** The request's own run: the root of the work. */
  runId: string;
  status: RunResult["status"];
  error?: string;
  person: string;
  /** Every run of the work, the root first. */
  runs: RunRef[];
  /** False when it ran past `maxMs` with runs still going. */
  done: boolean;
  deliverable: ReplayDeliverable;
  /** What of the original the replay named: a hit means contaminated. */
  leaks: string[];
}

export interface ReplayDeps {
  dataDir: string;
  store: Pick<RunStore, "getRunStart" | "getRunSummary" | "getRunEvents">;
  /** Run the request in process, as `actor` with `principal`'s rights. */
  /** `wakeAsked`: its jobs' ends wake the conversation, as for a person's turn. */
  run(
    workflow: string,
    input: unknown,
    o: { actor: string; principal?: string; trial: RunTrial; budgetJob?: string; params?: Record<string, unknown>; branch?: string; attachments?: RunAttachment[]; wakeAsked: true },
  ): Promise<RunResult>;
  /** Make the replay's test person (src/tests.ts `replayPerson`). */
  person(o: { sample: string; by: string; minutes: number }): Promise<string>;
  /** Is the run still in flight in this process? */
  isLive(workflow: string, runId: string): boolean;
  pollMs?: number;
  maxMs?: number;
}

export type Replay = (o: {
  workflow: string;
  input: unknown;
  trial: RunTrial & { sample: SampleScope };
  /** Who started the test: whose rights the replay has (none: the deployment key's). */
  by?: string;
  budgetJob?: string;
  params?: Record<string, unknown>;
  /** The test's side, as a Concept branch (none: the pages as they are). */
  branch?: string;
  /** The past request's files, where its run keeps them (`runId`). */
  attachments?: RunAttachment[];
}) => Promise<ReplayResult>;

export function createReplay(deps: ReplayDeps): Replay {
  const pollMs = deps.pollMs ?? POLL_MS;
  const maxMs = deps.maxMs ?? REPLAY_MAX_MS;
  return async ({ workflow, input, trial, by, budgetJob, params, branch, attachments }) => {
    const person = await deps.person({ sample: trial.sample.sample, by: by ?? "key", minutes: Math.ceil(maxMs / 60_000) });
    const sample: SampleScope = { ...trial.sample, person };
    const res = await deps.run(workflow, input, {
      actor: person,
      ...(by ? { principal: by } : {}),
      trial: { ...trial, sample },
      ...(budgetJob ? { budgetJob } : {}),
      ...(params ? { params } : {}),
      ...(branch ? { branch } : {}),
      ...(attachments?.length ? { attachments } : {}),
      wakeAsked: true,
    });
    const root = { workflow, runId: res.runId };
    // Done when its whole work is: asked each beat, from the stores.
    const until = Date.now() + maxMs;
    let runs: RunRef[] = [root];
    let done = false;
    for (;;) {
      runs = await membersOf(deps.dataDir, root);
      if ((await workDone({ store: deps.store, dataDir: deps.dataDir, isLive: deps.isLive }, runs)).done) {
        done = true;
        break;
      }
      if (Date.now() >= until) break;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    const marks = sample.source?.marks ?? [];
    const leaks = new Set<string>();
    if (marks.length) for (const r of runs) for (const hit of leaksIn(await deps.store.getRunEvents(r.workflow, r.runId).catch(() => []), marks)) leaks.add(hit);
    return {
      runId: res.runId,
      status: res.status,
      ...(res.error ? { error: res.error.message } : {}),
      person,
      runs,
      done,
      deliverable: await deliverableOf(deps, runs, sample.sample),
      leaks: [...leaks],
    };
  };
}

/** The replay's deliverable, from its runs (the root first). */
async function deliverableOf(deps: ReplayDeps, runs: readonly RunRef[], sample: string): Promise<ReplayDeliverable> {
  const ended = (
    await Promise.all(
      runs.map(async (r) => {
        const start = await deps.store.getRunStart(r.workflow, r.runId).catch(() => null);
        const summary = await deps.store.getRunSummary(r.workflow, r.runId).catch(() => null);
        return start && summary && !start.parentRunId ? { ref: r, start, summary } : null;
      }),
    )
  )
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((a, b) => a.start.ts.localeCompare(b.start.ts));
  const isJob = (w: string) => (JOB_WORKFLOWS as readonly string[]).includes(w);
  const lastTurn = ended.filter((x) => !isJob(x.ref.workflow)).at(-1);
  const lastJob = ended.filter((x) => isJob(x.ref.workflow) && x.start.job).at(-1);
  const text = lastTurn ? replyOf(lastTurn.summary.output).text : undefined;
  const job = lastJob?.start.job;
  return {
    ...(text ? { text } : {}),
    ...(job ? { job } : {}),
    artifacts: (lastJob && deliveredOf(lastJob.summary.output)) ?? [],
    held: job ? await heldOf(join(jobRoot(deps.dataDir, job), "held")) : [],
    notes: await notesOf(deps.dataDir, sample),
  };
}

/** The held records in `dir`, oldest first. */
async function heldOf(dir: string): Promise<HeldRecord[]> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(".json")).sort();
  const out: HeldRecord[] = [];
  for (const name of names) {
    const file = join(dir, name);
    const r = JSON.parse(await readFile(file, "utf-8").catch(() => "{}")) as Record<string, unknown>;
    if (r["kind"] !== "push" && r["kind"] !== "pull-request" && r["kind"] !== "publish") continue;
    const str = (k: string) => (typeof r[k] === "string" && r[k] ? { [k]: r[k] as string } : {});
    out.push({ kind: r["kind"], file, ...str("what"), ...str("name"), ...str("branch"), ...str("sha"), ...str("message"), ...str("url"), ...str("head"), ...str("base"), ...str("title"), ...str("body") });
  }
  return out;
}
