import { basename } from "node:path";
import { z } from "zod";
import type { JobIndex } from "../../../job-index.js";
import { isFirstParty, type RunEvent, type StepContext } from "../../../core.js";
import type { ArtifactsCapability } from "../../../capabilities.js";
import { jobRoot, readJobRecord, type JobLaunch, type JobsCapability } from "../../../jobs.js";
import type { SharedData } from "../../../apps/shared-data.js";
import { pageCall } from "../../../run-step.js";
import { appScoped } from "../../../session-store.js";
import { loadRunAttachments, type Attachment } from "../../../ai/attachments.js";

/**
 * The `job/list` / `job/get` / `job/read` steps are thin over the job
 * INDEX (`src/job-index.ts`) that `createStrut` builds into
 * `ctx.services.jobs` — the same reads `GET /jobs[/:id]` serves. A bare
 * bag (`standardServices` with no stores) keeps the record's writer only;
 * its index methods are absent, and the steps say so.
 */
export function requireJobIndex(services: unknown): JobIndex {
  const jobs = (services as { jobs?: JobsCapability } | undefined)?.jobs;
  if (!jobs?.list || !jobs.get || !jobs.read) {
    throw new Error(
      "job/* steps need the job index (ctx.services.jobs with list/get/read). " +
        "The standard strut server provides it; embedders build one with createJobIndex (import from 'strut').",
    );
  }
  return jobs as JobIndex;
}

/**
 * A call about the files of an app's job, made where that app keeps its data
 * (`data: { shared: true }`, src/apps/shared-data.ts): its answer, or
 * undefined, and the step goes on here. `job` is the job's id, or the prefix
 * a listing is held to. The job this run is working in is always here.
 */
export async function onJobsServer(ctx: StepContext | undefined, type: string, job: string | undefined, config: Record<string, unknown>): Promise<{ output: unknown } | undefined> {
  const shared = (ctx?.services as { sharedData?: SharedData } | undefined)?.sharedData;
  if (!shared || !job || job === ctx?.job) return undefined;
  const own = ctx?.app && job.startsWith(appScoped(ctx.app.name, "")) ? ctx.app : undefined;
  const name = own?.name ?? (await shared.appOfJob(job));
  return name ? shared.call({ name, ...(own ? { version: own.version } : {}) }, type, config, ctx?.principal ?? ctx?.actor) : undefined;
}

/** `job/start` / `job/continue` launch through `ctx.services.jobs.launch`,
 *  which `createStrut` sets: a detached run needs the server's launcher. */
export function requireJobLaunch(services: unknown): NonNullable<JobsCapability["launch"]> {
  const launch = (services as { jobs?: JobsCapability } | undefined)?.jobs?.launch;
  if (!launch) {
    throw new Error(
      "job/start and job/continue need a server to launch the job on (ctx.services.jobs.launch). " +
        "The standard strut server provides it.",
    );
  }
  return launch;
}

/** `job/cancel` cancels through `ctx.services.jobs.cancel`, which
 *  `createStrut` sets: cancelling a live run needs the server's controllers. */
export function requireJobCancel(services: unknown): NonNullable<JobsCapability["cancel"]> {
  const cancel = (services as { jobs?: JobsCapability } | undefined)?.jobs?.cancel;
  if (!cancel) {
    throw new Error(
      "job/cancel needs a server to cancel the job on (ctx.services.jobs.cancel). " +
        "The standard strut server provides it.",
    );
  }
  return cancel;
}

/** What job/start and job/continue return. */
export const launchOutput = z.object({
  job: z.string(),
  runId: z.string(),
  callback: z.boolean(),
  workflow: z.string().optional().describe("The workflow the job's run is (job, builder): for a continue, the one the job's newest turn ran."),
  held: z.literal(true).optional().describe("In a TRIAL only: the job was NOT started (a trial starts nothing outside itself). `runId` is empty; say what you would say had it started."),
});

/** job/start's and job/continue's `attachments`: the files of this
 *  conversation to hand the job, by name. */
export const attachmentsField = z
  .array(z.string())
  .optional()
  .describe(
    "Files the person attached to this message, or to an earlier one of this conversation, to hand the job, by name as the message shows them ([attachment] <name> …). The job does not see this conversation: a file it needs goes with it — it gets the file as you see it, and saved on disk.",
  );

/**
 * The files the model named, read back for the job's launch from the
 * artifacts of the run each came with: THIS run's (`ctx.attachments`,
 * `POST …/run { attachments }`), then — for an agent with a `session`,
 * which adds them to its tools' `ctx.attachments` — the ones its thread's
 * earlier turns carried, newest first. A name as the message showed it, or
 * the saved file's (`image-2.png`, when two had one name); the first match
 * wins, so a name attached twice is the newest. A name no message had is
 * refused with the ones the conversation has.
 *
 * A name that misses exactly is tried again loosely (`loose`): a model
 * writes the spaces it sees as plain ones, and macOS names a screenshot
 * "… at 10.59.07<U+202F>AM.png", a narrow no-break space (2026-12-01).
 */
export async function handedOn(ctx: StepContext, names: string[] | undefined): Promise<Attachment[] | undefined> {
  if (!names?.length) return undefined;
  const all = ctx.attachments ?? [];
  const named = (n: string) =>
    all.find((a) => a.name === n) ??
    all.find((a) => basename(a.path) === n) ??
    all.find((a) => loose(a.name) === loose(n)) ??
    all.find((a) => loose(basename(a.path)) === loose(n));
  const unknown = names.filter((n) => !named(n));
  if (unknown.length) {
    const have = [...new Set(all.map((a) => a.name))];
    throw new Error(
      `attachments: no file named ${unknown.map((n) => `"${n}"`).join(", ")} on this message or an earlier one — ${have.length ? `this conversation has ${have.map((n) => `"${n}"`).join(", ")}` : "this conversation has none"}`,
    );
  }
  const picked = [...new Set(names.map((n) => named(n)!))];
  const artifacts = (ctx.services as { artifacts?: ArtifactsCapability } | undefined)?.artifacts;
  if (!artifacts) throw new Error("attachments: no artifacts capability to read the conversation's files from");
  const loaded = await Promise.all(picked.map((a) => loadRunAttachments(artifacts, a.runId ?? ctx.runId, [a])));
  return loaded.flat().map(({ name, mediaType, bytes }) => ({ name, mediaType, bytes }));
}

/** A file name as a model could retype it: compatibility-normalized (a
 *  no-break or narrow space is a space), each run of white space one
 *  space, trimmed. */
function loose(name: string): string {
  return name.normalize("NFKC").replace(/\s+/g, " ").trim();
}

/** What a launch journals: the job and run it started, and the workflow
 *  the run is (absent in a journal from before it was kept). */
interface LaunchRecord {
  job: string;
  runId: string;
  callback: boolean;
  workflow?: string;
  /** A trial (src/trials.ts): nothing was launched. */
  held?: true;
}

/**
 * Launch once, even across a resume. The handle is journaled as a synthetic
 * `step.end` (no stepType) right after the launch, as strut/run-workflow
 * does: at `<path>#launch` for a DAG step, and for an agent's tool call at
 * `<agent path>#<call>` — the slice of the journal the agent step is handed
 * and its tool calls share. A resumed turn that makes the same call again
 * gets the job already running, not a second one. `job` narrows a record to
 * that job (job/continue); job/start takes whatever it started.
 */
export async function launchOnce(
  ctx: StepContext,
  launch: NonNullable<JobsCapability["launch"]>,
  opts: Omit<JobLaunch, "from" | "actor" | "principal" | "mcp">,
  match?: string,
): Promise<LaunchRecord> {
  // A trial starts nothing outside itself (src/trials.ts): the job is held,
  // and the caller goes on as if it had started — its brief is what is judged.
  if (ctx.trial) return { job: opts.job, runId: "", callback: false, ...(opts.workflow ? { workflow: opts.workflow } : {}), held: true };
  const key = journalKey(ctx, "launch");
  const prior = key ? (ctx.journal?.[key] as Partial<LaunchRecord> | undefined) : undefined;
  if (prior && typeof prior.job === "string" && typeof prior.runId === "string" && (!match || prior.job === match)) {
    return { job: prior.job, runId: prior.runId, callback: !!prior.callback, ...(typeof prior.workflow === "string" ? { workflow: prior.workflow } : {}) };
  }
  const { runId, callback, workflow } = await launch({
    ...opts,
    from: ctx.runId,
    ...(ctx.actor ? { actor: ctx.actor } : {}),
    ...(ctx.principal ? { principal: ctx.principal } : {}),
    // The caller this turn can reach, the job can reach — unless the agent
    // that called this has `mcp: false` (its tools' ctx has none).
    ...(ctx.mcp?.length ? { mcp: ctx.mcp } : {}),
    // The model this turn runs on, for a job the person picked none for.
    ...(ctx.turnModel ? { model: ctx.turnModel } : {}),
  });
  const record: LaunchRecord = { job: opts.job, runId, callback, ...(workflow ? { workflow } : {}) };
  await journal(ctx, key, record);
  return record;
}

/**
 * Where a step journals what it did, so a resumed run that makes the same
 * call again finds it rather than doing it twice: a synthetic `step.end`
 * (no stepType) at `<path>#<suffix>` for a DAG step, and for an agent's
 * tool call at `<agent path>#<call>` — the slice of the journal the agent
 * step is handed and its tool calls share (`ctx.journal`). Undefined
 * outside a run.
 */
export function journalKey(ctx: StepContext, suffix: string): string | undefined {
  const cut = ctx.path.lastIndexOf("/");
  return !ctx.path ? undefined : ctx.agentTool && cut > 0 ? `${ctx.path.slice(0, cut)}#${ctx.path.slice(cut + 1)}` : `${ctx.path}#${suffix}`;
}

/** Journal `record` at `key` (`journalKey`). */
export async function journal(ctx: StepContext, key: string | undefined, record: unknown): Promise<void> {
  if (!key || !ctx.emit) return;
  // The runner stamps ts/runId (strut/run-workflow's cast).
  await (ctx.emit as unknown as (e: Partial<RunEvent> & { type: RunEvent["type"] }) => Promise<void>)({ type: "step.end", path: key, output: record });
}

/**
 * A PERSON's act on a job's claims (`job/verify`): what a person does at
 * `POST /jobs/:id/verify`, from strut's own app (plans/jamie-app.md §5).
 * Like `proposal/decide`, it runs only as a FIRST-PARTY page's own call
 * (a one-step run) — never from
 * a page a model wrote, never as an agent's tool (an agent verifies with
 * `meta/verify-job`, and what it says is never a person's word) — and only
 * on a job the viewer launched a run of (the record's `actors`).
 */
export async function requirePersonOnJob(
  ctx: StepContext,
  type: string,
  job: string,
): Promise<JobsCapability> {
  if (!isFirstParty(ctx.app) || !ctx.actor || !pageCall(ctx)) {
    throw new Error(`${type} is a person's act: it runs only as strut's own app's call, for its viewer (plans/jamie-app.md §5). An agent verifies with meta/verify-job.`);
  }
  const jobs = (ctx.services as { jobs?: JobsCapability; dataDir?: string } | undefined)?.jobs;
  const dataDir = (ctx.services as { dataDir?: string } | undefined)?.dataDir;
  if (!jobs || !dataDir) throw new Error(`${type} needs the job index (ctx.services.jobs); the standard strut server provides it.`);
  const rec = await readJobRecord(jobRoot(dataDir, job)).catch(() => null);
  if (!rec) throw new Error(`No job "${job}"`);
  const actors = rec.actors ?? (rec.createdBy ? [rec.createdBy] : []);
  if (!actors.includes(ctx.actor)) throw new Error(`${type}: job "${job}" is not one you started — only the people who ran it act on its claims`);
  return jobs;
}
