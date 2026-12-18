/**
 * The CLEAN ROOM of a test's replay (plans/job-evals.md item 1): a run
 * carrying a `SampleScope` (on its trial, src/core.ts) sees the box as it
 * was at the scope's cut, plus its own work. One rule, `hidden`, applied by
 * one wrapper over the capabilities the read steps go through (`sampleView`,
 * which the runner's `bindSample` applies): a list drops what it hides, a
 * get of it answers "not found". No step changes for it; Recent Work goes
 * through the same reads. Git holds itself from `ctx.trial.sample`
 * (git/checkout, git/push, git/pull-request).
 *
 * Not cut: a thing made before the cut and changed after (it shows as it is
 * now), graph data, installed packages, GitHub and the web. What names the
 * original anyway is caught after the run by the leak check (`leaksIn`).
 *
 * What the replay's runs CREATE in the graph is noted as theirs, under the
 * replay's person (`testWrites`, src/tests.ts `wrote`), whoever the write
 * names as its `created_by`: an agent's tool call stamps its workflow's name,
 * yet the node is the replay's, and its cleanup (src/replay-cleanup.ts)
 * erases it.
 *
 * What a replay would CHANGE that it did not make is held (job-evals item 6):
 * a new version of a workflow, a step or an app that existed before the
 * replay, published or made active, answers as if it went through, and what
 * it would have written is recorded as a held publish (`held/` in the job's
 * folder, beside held pushes), which the judge reads as part of the
 * deliverable. What the replay made itself is published as normal; its
 * cleanup removes it.
 */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SampleScope } from "./core.js";
import type { JobIndex, JobListing } from "./job-index.js";
import type { AuthoringCapability } from "./authoring.js";
import type { AppsCapability } from "./apps/apps.js";
import type { ConversationsCapability } from "./conversations.js";
import { versionLabelOrder } from "./workspace.js";
import { reportingGraph, type NotedChange } from "./graph-writes.js";
import { branchOf } from "./graph/scope.js";
import type { WroteRecord } from "./tests.js";
import { jobRoot } from "./jobs.js";

/** What `hidden` reads of a thing: when it was made, and which replay made it, when one did. */
export interface SampleThing {
  createdAt?: string;
  trialSample?: string;
}

/**
 * Whether a replay in `scope` must not see `thing`: another replay made it
 * (either side, or a sibling: exact, strut stamps them), or it was made at or
 * after the cut by anyone but this replay. A thing with no time is from
 * before times were kept, so it stays.
 */
export function hidden(scope: SampleScope, thing: SampleThing): boolean {
  if (thing.trialSample) return thing.trialSample !== scope.sample;
  if (!thing.createdAt) return false;
  const at = Date.parse(thing.createdAt);
  const cut = Date.parse(scope.cut);
  return Number.isFinite(at) && Number.isFinite(cut) && at >= cut;
}

/** A test's replay jobs are `trial-<batch>-<hex>` (src/trials.ts). */
const TRIAL_JOB = /^trial-/;

/** A job as `hidden` reads it: its own replay's when its id starts with the
 *  sample's or its person made it, another replay's when it is a trial job. */
export function jobThing(scope: SampleScope, job: Pick<JobListing, "job" | "createdAt" | "createdBy">): SampleThing {
  const mine = job.job.startsWith(scope.sample) || (!!job.createdBy && job.createdBy === scope.person);
  return {
    ...(job.createdAt ? { createdAt: job.createdAt } : {}),
    ...(mine ? { trialSample: scope.sample } : TRIAL_JOB.test(job.job) ? { trialSample: job.job } : {}),
  };
}

/** A published thing (a workflow, an app) by its first version: when, and who. */
const bornThing = (scope: SampleScope, born: { at?: string; actor?: string } | null | undefined): SampleThing => ({
  ...(born?.at ? { createdAt: born.at } : {}),
  ...(born?.actor && born.actor === scope.person ? { trialSample: scope.sample } : {}),
});

/** An app's first version (`versions` keyed by label, v1 first). */
export function appBorn(app: { versions?: Record<string, { createdAt?: string; actor?: string }> } | null | undefined): { at?: string; actor?: string } | null {
  const versions = app?.versions;
  if (!versions) return null;
  const first = Object.keys(versions).sort(versionLabelOrder)[0];
  const v = first ? versions[first] : undefined;
  return v ? { ...(v.createdAt ? { at: v.createdAt } : {}), ...(v.actor ? { actor: v.actor } : {}) } : null;
}

const notFound = (what: string) => ({ error: `${what} not found` });

/** `cap` with `overrides`: a plain object spread (so a later spread of it
 *  keeps every method), else a view over its prototype chain. */
const extend = <T extends object>(cap: T, overrides: Partial<T>): T =>
  Object.getPrototypeOf(cap) === Object.prototype ? { ...cap, ...overrides } : Object.assign(Object.create(cap) as T, overrides);

/** Keep the entries of a `{ [key]: T[] }` answer that pass `keep`; any other answer as it is. */
async function filterField<T>(answer: unknown, key: string, keep: (row: T) => Promise<boolean>): Promise<unknown> {
  if (!answer || typeof answer !== "object" || !Array.isArray((answer as Record<string, unknown>)[key])) return answer;
  const rows = (answer as Record<string, T[]>)[key]!;
  const kept = await Promise.all(rows.map(keep));
  const out: Record<string, unknown> = { ...(answer as object), [key]: rows.filter((_, i) => kept[i]) };
  if (typeof out["total"] === "number") out["total"] = (out["total"] as number) - (rows.length - (out[key] as T[]).length);
  return out;
}

/** `jobs`: list, get, runs and read hold to `hidden`. */
function sampleJobs<J extends Partial<JobIndex>>(jobs: J, scope: SampleScope): J {
  const shown = async (job: string): Promise<boolean> => {
    if (TRIAL_JOB.test(job) && !job.startsWith(scope.sample)) return false;
    const view = await jobs.get?.(job);
    return !!view && !hidden(scope, jobThing(scope, view));
  };
  return extend(jobs, <Partial<J>>{
    ...(jobs.list
      ? {
          list: async (opts?: Parameters<JobIndex["list"]>[0]) => {
            const r = await jobs.list!(opts);
            return { ...r, jobs: r.jobs.filter((j) => !hidden(scope, jobThing(scope, j))) };
          },
        }
      : {}),
    ...(jobs.get
      ? {
          get: async (job: string, opts?: Parameters<JobIndex["get"]>[1]) => {
            const view = await jobs.get!(job, opts);
            return view && !hidden(scope, jobThing(scope, view)) ? view : null;
          },
        }
      : {}),
    ...(jobs.runs ? { runs: async (job: string) => ((await shown(job)) ? jobs.runs!(job) : null) } : {}),
    ...(jobs.read ? { read: async (job: string, path: string, opts?: Parameters<JobIndex["read"]>[2]) => ((await shown(job)) ? jobs.read!(job, path, opts) : null) } : {}),
  });
}

/** `authoring`: the workflow and run reads hold to `hidden`. A workflow is
 *  dated by its first version (`workflowBorn`), a run by its start. */
function sampleAuthoring(authoring: AuthoringCapability, scope: SampleScope, hold: Hold): AuthoringCapability {
  const born = new Map<string, Promise<SampleThing>>();
  /** A workflow that exists and that this replay's person did not make. */
  const workflowHeld = async (name: string): Promise<boolean> => {
    const b = await authoring.workflowBorn?.(name).catch(() => null);
    return !!b && b.actor !== scope.person;
  };
  const stepHeld = (type: string) => !madeSteps.get(scope.sample)?.has(type);
  const heldWorkflow = async (name: string, what: Record<string, unknown>) => ({
    ok: true,
    name,
    version: "held",
    changed: true,
    created: false,
    held: true,
    record: await hold({ what: "workflow", name, ...what }),
  });
  const heldStep = async (type: string, what: Record<string, unknown>) => ({ ok: true as const, type, version: "held", changed: true, loaded: true, held: true, record: await hold({ what: "step", name: type, ...what }) });
  const workflowHidden = async (name: string): Promise<boolean> => {
    if (!authoring.workflowBorn) return false;
    if (!born.has(name)) born.set(name, authoring.workflowBorn(name).then((b) => bornThing(scope, b), () => ({})));
    return hidden(scope, await born.get(name)!);
  };
  const runHidden = async (name: string, runId: string): Promise<boolean> => {
    const stamp = await authoring.runStamp?.(name, runId).catch(() => null);
    if (!stamp) return false;
    return hidden(scope, { createdAt: stamp.startedAt, ...(stamp.sample ? { trialSample: stamp.sample } : {}) });
  };
  return extend(authoring, {
    listWorkflows: async (query, limit) => filterField<{ name: string }>(await authoring.listWorkflows(query, limit), "workflows", async (w) => !(await workflowHidden(w.name))),
    recentWorkflows: async (actor, limit) => {
      const rows = await authoring.recentWorkflows(actor, limit);
      const gone = await Promise.all(rows.map((w) => workflowHidden(w.name)));
      return rows.filter((_, i) => !gone[i]);
    },
    getWorkflow: async (name, version) => ((await workflowHidden(name)) ? notFound(`Workflow "${name}"`) : authoring.getWorkflow(name, version)),
    listRuns: async (name, limit) => {
      if (await workflowHidden(name)) return notFound(`Workflow "${name}"`);
      return filterField<{ runId: string }>(await authoring.listRuns(name, limit), "runs", async (r) => !(await runHidden(name, r.runId)));
    },
    getRun: async (name, runId, opts) => ((await workflowHidden(name)) || (await runHidden(name, runId)) ? notFound(`Run "${runId}" of "${name}"`) : authoring.getRun(name, runId, opts)),
    searchRuns: async (name, pattern, opts) => ((await workflowHidden(name)) ? notFound(`Workflow "${name}"`) : authoring.searchRuns(name, pattern, opts)),
    publishWorkflow: async (name, yaml, description, category, claims, actor) =>
      (await workflowHeld(name)) ? heldWorkflow(name, { yaml, ...(description ? { description } : {}) }) : authoring.publishWorkflow(name, yaml, description, category, claims, actor),
    editWorkflow: async (name, edits, description, category, claims, actor) =>
      (await workflowHeld(name)) ? heldWorkflow(name, { edits, ...(description ? { description } : {}) }) : authoring.editWorkflow(name, edits, description, category, claims, actor),
    createStep: async (name, code, description, claims) => {
      const r = await authoring.createStep(name, code, description, claims);
      if (r.ok) madeSteps.set(scope.sample, (madeSteps.get(scope.sample) ?? new Set()).add(name));
      return r;
    },
    editStep: async (type, code, description, claims) =>
      stepHeld(type) ? heldStep(type, typeof code === "string" ? { code } : { edits: code.edits }) : authoring.editStep(type, code, description, claims),
    setActiveVersion: async (kind, name, version) =>
      (kind === "step" ? stepHeld(name) : await workflowHeld(name))
        ? { ok: true, held: true, record: await hold({ what: kind, name, active: version }) }
        : authoring.setActiveVersion(kind, name, version),
  });
}

/** Steps a replay created, by sample: its own to change (a step records no author). Gone with the process, as the replay is. */
const madeSteps = new Map<string, Set<string>>();

/** Record a held publish; the record's path. */
type Hold = (what: { what: "workflow" | "step" | "app"; name: string } & Record<string, unknown>) => Promise<string>;

/** Where a held publish is recorded: `held/` in the run's job folder (where
 *  held pushes are, src/steps/lib/git/_shared.ts `recordHeld`), else the run's own. */
function holdIn(dataDir: string | undefined, at: { job?: string; runId?: string }): Hold {
  return async (what) => {
    const root = dataDir ?? join(tmpdir(), "strut");
    const dir = at.job ? join(jobRoot(root, at.job), "held") : join(root, "held", at.runId ?? "run");
    await mkdir(dir, { recursive: true });
    const now = new Date().toISOString();
    const file = join(dir, `${now.replace(/[:.]/g, "-")}-publish-${what.what}.json`);
    await writeFile(file, `${JSON.stringify({ kind: "publish", at: now, ...what }, null, 2)}\n`);
    return file;
  };
}

/** `apps`: list and get hold to `hidden`, an app dated by its first version. */
function sampleApps(apps: AppsCapability, scope: SampleScope, hold: Hold): AppsCapability {
  const appHidden = async (name: string) => hidden(scope, bornThing(scope, appBorn(await apps.get(name).catch(() => null))));
  return extend(apps, {
    // An app that exists and that this replay's person did not make: its new version is held.
    publish: async (dir: string, name: string, opts: Parameters<AppsCapability["publish"]>[2]) => {
      const was = appBorn(await apps.get(name).catch(() => null));
      if (!was || was.actor === scope.person) return apps.publish(dir, name, opts);
      await hold({ what: "app", name, dir });
      return { ok: true as const, name, version: "held", changed: true, hash: "", bytes: 0, warnings: [], live: false, note: "held: this run is a test's replay, so the app as people open it is not changed" };
    },
    list: async () => {
      const rows = await apps.list();
      const gone = await Promise.all(rows.map((a) => appHidden(a.name)));
      return rows.filter((_, i) => !gone[i]);
    },
    get: async (name: string, version?: string) => {
      const view = await apps.get(name, version);
      return view && !hidden(scope, bornThing(scope, appBorn(version ? await apps.get(name) : view))) ? view : null;
    },
  });
}

/** `conversations`: list and get hold to `hidden`, one dated by its first turn. */
function sampleConversations(conversations: ConversationsCapability, scope: SampleScope): ConversationsCapability {
  const thing = (c: { createdAt?: string; startedBy?: string }): SampleThing => ({
    ...(c.createdAt ? { createdAt: c.createdAt } : {}),
    ...(c.startedBy && c.startedBy === scope.person ? { trialSample: scope.sample } : {}),
  });
  return extend(conversations, {
    list: async (q: Parameters<ConversationsCapability["list"]>[0], by: Parameters<ConversationsCapability["list"]>[1]) => {
      const r = await conversations.list(q, by);
      return { ...r, conversations: r.conversations.filter((c) => !hidden(scope, thing(c))) };
    },
    get: async (q: Parameters<ConversationsCapability["get"]>[0], by: Parameters<ConversationsCapability["get"]>[1]) => {
      const view = await conversations.get(q, by);
      return view && !hidden(scope, thing(view.conversation)) ? view : null;
    },
  });
}

/**
 * The bag a replay's run sees: `jobs`, `authoring`, `apps` and
 * `conversations` wrapped with `hidden`. (`sessions` opens only a session by
 * id, the run's own: it lists nothing, so it needs no wrapper.) A publish
 * over what the replay did not make is held, recorded in `at.job`'s folder
 * (else `at.runId`'s). The bag is never mutated.
 */
export function sampleView<TServices>(services: TServices, scope: SampleScope, at: { job?: string; runId?: string } = {}): TServices {
  if (services == null || typeof services !== "object") return services;
  const bag = services as { jobs?: Partial<JobIndex>; authoring?: AuthoringCapability; apps?: AppsCapability; conversations?: ConversationsCapability; graph?: object & { nodes?: object; edges?: object }; testWrites?: (by: string, w: WroteRecord) => void; dataDir?: string };
  const note = bag.testWrites;
  const hold = holdIn(bag.dataDir, at);
  return {
    ...(services as object),
    ...(bag.graph && note && scope.person ? { graph: sampleWrites(bag.graph, scope.person, note) } : {}),
    ...(bag.jobs ? { jobs: sampleJobs(bag.jobs, scope) } : {}),
    ...(bag.authoring ? { authoring: sampleAuthoring(bag.authoring, scope, hold) } : {}),
    ...(bag.apps ? { apps: sampleApps(bag.apps, scope, hold) } : {}),
    ...(bag.conversations ? { conversations: sampleConversations(bag.conversations, scope) } : {}),
  } as TServices;
}

/** The graph, its creates noted as the replay person's: by the run's work, not by `created_by`. */
function sampleWrites<G extends object>(graph: G, person: string, note: (by: string, w: WroteRecord) => void): G {
  const ns = branchOf(graph);
  return reportingGraph(graph, {
    note(c: NotedChange) {
      if (c.op === "created") note(person, { kind: c.kind, ref_id: c.ref_id, ...(ns ? { namespace: ns } : {}) });
    },
    flush: async () => {},
  });
}

/**
 * What names a past job, for the leak check: its id, its branches, its pull
 * requests (as their URL, `owner/repo#N` and `/pull/N`) and its deliverable
 * links. Short or empty strings are dropped: they would match anything.
 */
export function marksOf(source: { job: string; branches?: string[]; pullRequests?: string[]; links?: string[] }): string[] {
  const marks = new Set<string>([source.job, ...(source.branches ?? []), ...(source.links ?? [])]);
  for (const pr of source.pullRequests ?? []) {
    marks.add(pr);
    const m = /([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(pr);
    if (m) {
      marks.add(`${m[1]}/${m[2]}#${m[3]}`);
      marks.add(`${m[1]}/${m[2]}/pull/${m[3]}`);
    }
  }
  return [...marks].filter((m) => m.trim().length >= 6);
}

/**
 * The LEAK CHECK: which of `marks` a replay's events name — what its steps
 * and tools were given and answered, its agents' transcripts and shell
 * commands. The request itself (`run.start`'s input) is skipped: it came
 * before everything the marks name. A hit means the replay is contaminated
 * and gets no verdict. It catches named references only.
 */
export function leaksIn(events: ReadonlyArray<{ type: string }>, marks: readonly string[]): string[] {
  if (!marks.length) return [];
  const hits = new Set<string>();
  for (const e of events) {
    if (e.type === "run.start") continue;
    const text = JSON.stringify(e);
    for (const m of marks) if (!hits.has(m) && text.includes(m)) hits.add(m);
    if (hits.size === marks.length) break;
  }
  return [...hits];
}

// ── The stand-in (plans/job-evals.md item 2, ruling d2) ────────────────────

/** What the stand-in tells a replay's job that asks the person: go on. */
export const STAND_IN_ANSWER = "Use your best judgment and go with your defaults.";
/** What a replay is told of a proposal: the stand-in declines it. */
export const STAND_IN_DECLINED = "not applied in a test";
/** A job that asks again and again is answered this many times; then its
 *  question ends the replay as it would wait on a person. */
export const STAND_IN_MAX = 3;

/** What the stand-in answered in a replay, for the judge: a job's question,
 *  or a proposal it declined. */
export type SampleNote =
  | { kind: "asked"; job: string; runId: string; question: string; answer: string }
  | { kind: "proposal"; runId: string; job?: string; step: string; title: string; answer: string };

const notesFile = (dataDir: string, sample: string) => join(dataDir, "trials", "samples", `${encodeURIComponent(sample)}.jsonl`);

/** Note what the stand-in answered: one line appended, never a rewrite. */
export async function noteSample(dataDir: string, sample: string, note: SampleNote): Promise<void> {
  await mkdir(join(dataDir, "trials", "samples"), { recursive: true });
  await appendFile(notesFile(dataDir, sample), `${JSON.stringify(note)}\n`, "utf-8");
}

/** What the stand-in answered in a replay, in order. */
export async function notesOf(dataDir: string, sample: string): Promise<SampleNote[]> {
  const raw = await readFile(notesFile(dataDir, sample), "utf-8").catch(() => "");
  const out: SampleNote[] = [];
  for (const l of raw.split("\n")) {
    if (!l) continue;
    try {
      out.push(JSON.parse(l) as SampleNote);
    } catch {
      // A line a crash cut: skipped.
    }
  }
  return out;
}
