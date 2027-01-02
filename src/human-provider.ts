/**
 * WHO ANSWERS THE `human` STEP: a package that says so.
 *
 * The `human` step asks a person and waits. Who the people are, how a task
 * reaches one and what an answer earns is not strut's: a package holds all
 * of it, and names in its `strut.yaml` the steps of its own strut calls
 * (`provides.human`, as `provides.git` names a forge's steps):
 *
 *   provides:
 *     human:
 *       ask: ask            # steps/ask.ts
 *       settled: settled    # steps/settled.ts
 *       cancel: cancel      # steps/cancel.ts, optional
 *       declare: declare    # steps/declare.ts, optional
 *       video: LIVEKIT_URL  # a secret, optional
 *
 * - `ask` is handed the `human` step's ask (`HumanAsk`) each time that step
 *   runs: when the run first reaches it, and again each time the run wakes.
 *   So it finds the ask it made before by `workflow`, `runId` and `path`,
 *   and answers one of (`humanAnswer`):
 *     { status: "open", id }          still waiting: the run parks on it
 *     { status: "settled", output }   the `human` step's output
 *     { status: "none" }              not a task type of this package
 *   A throw fails the `human` step with that message, so `onError` runs
 *   (`task_expired: …`).
 * - `settled` is asked `{ id }` and answers `{ settled: boolean }`: whether
 *   an ask that was open no longer is. Strut asks right after a run parks
 *   and for every waiting run when it starts, so a wake that a restart lost
 *   still happens.
 * - `cancel` is told `{ id, workflow, runId }` when the run that waited on
 *   an ask is cancelled.
 * - `declare` is handed the kinds of work an app declares (`tasks:` in its
 *   app.yaml) when the app's `worker:` names this package: `{ app, title,
 *   tasks }`, the app's name and title and each declaration as it wrote it, at the app's publish, before its
 *   version is recorded (`declareToPackage`, below). It answers `{ created,
 *   changed }` (`humanDeclared`), the names it made and the ones whose
 *   app's fields it changed; a throw refuses the publish with its message.
 *   Which fields an app may write, and what a new one starts as, are the
 *   package's to say. Without it, an app on this package declares none.
 *
 * - `video` is not a step: it names the secret that holds the address of the
 *   package's live video server, for work a person watches as it happens. A
 *   linked box's page copied here may join rooms on that server, and no other
 *   (src/apps/peer-pages.ts).
 *
 * When an ask leaves `open`, the package's step wakes its run:
 * `ctx.services.parking.wake(workflow, runId)`. The run replays, its `human`
 * step asks again and finds the answer. A wake is only a "look again": one
 * that comes early costs a replay and changes nothing.
 *
 * A run parks on `human:<package>:<id>`. One package answers on a box: a
 * second that names `provides.human` is refused at install.
 *
 * WORK A PERSON STARTS (`ctx.services.humanStart`, `HumanStart`): some work
 * begins with the worker (a document in front of them to scan), and its
 * workflow's first step asks them for it. That package's step, called by
 * the person who takes the work up, starts a run of such a workflow, as the
 * workflow's owner, who pays for what it does, never the worker: only a
 * workflow whose first step is the `human` step of that work and that runs
 * nothing before it (`firstAsk`), so a person's tap starts nothing but the
 * ask they answer. It answers the ask the run will make (`workflow`,
 * `runId`, `path`), so the package hands that task to the person who
 * started it. Only the package that answers `human` here holds it
 * (src/packages/fence.ts), and only in a call with a person.
 */
import { z } from "zod";
import type { AnyStepDef, Flow, StepContext } from "./core.js";
import { unfencedServicesOf } from "./packages/fence.js";
import type { RunControl } from "./run-control.js";

/** What a `human` step asked of a package parks on: `human:<package>:<id>`. */
export const HUMAN_PARK_PREFIX = "human";

/** The most a `human` step may ask for: files a worker may open, hours a
 *  task may wait, and workers answering one task. */
export const FILES_MAX = 200;
export const WITHIN_HOURS_MAX = 365 * 24;
export const COPIES_MAX = 10;

/** The steps a `provides.human` entry names. */
export const HUMAN_STEPS = ["ask", "settled", "cancel", "declare"] as const;
export type HumanStep = (typeof HUMAN_STEPS)[number];

/** The package that answers `human` on a box, its steps by their full types. */
export interface HumanProvider {
  package: string;
  ask: string;
  settled: string;
  cancel?: string;
  declare?: string;
  /** The secret that holds its live video server's address. */
  video?: string;
}

/** What a `declare` step is handed: the app, by its full name, its title
 *  (what an admin knows it by), and its `tasks:` as written. */
export interface HumanDeclare {
  app: string;
  title: string;
  tasks: Record<string, Record<string, unknown>>;
}

/** What a `declare` step answers. */
export const humanDeclared = z.object({ created: z.array(z.string()), changed: z.array(z.string()) });

/** A `provides.human` entry as an install records it: full step types. */
export type ProvidesHuman = Omit<HumanProvider, "package">;

/** What the `ask` step is handed: the `human` step's config and the place
 *  in the run that asked. The same ask comes again at every wake. */
export interface HumanAsk {
  task: string;
  show?: unknown;
  files?: string[];
  withinHours?: number;
  copies?: number;
  workflow: string;
  runId: string;
  /** The `human` step's path in its run: with `workflow` and `runId`, the
   *  ask's identity. */
  path: string;
  job?: string;
}

/** An ask's id: what the package calls it. Part of a park target, so no
 *  spaces and not long. */
const ASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** What the `human` step returns, as the package answers it. */
const ATTACHMENT = z.object({ name: z.string(), mediaType: z.string(), size: z.number(), path: z.string() });
export const humanOutput = z.object({
  answer: z.unknown(),
  by: z.string(),
  task: z.string(),
  pay: z.object({ msat: z.number(), usd: z.number().optional() }).optional(),
  answers: z.array(z.object({ answer: z.unknown(), by: z.string(), agrees: z.boolean(), attachments: z.array(ATTACHMENT).optional() })).optional(),
  attachments: z.array(ATTACHMENT).optional(),
});

/** What an `ask` step answers. */
export const humanAnswer = z.discriminatedUnion("status", [
  z.object({ status: z.literal("open"), id: z.string().regex(ASK_ID, "an ask's id is letters, digits, . _ : and -, at most 128") }),
  z.object({ status: z.literal("settled"), output: humanOutput }),
  z.object({ status: z.literal("none") }),
]);
export type HumanAnswer = z.infer<typeof humanAnswer>;

export const humanTarget = (pkg: string, id: string): string => `${HUMAN_PARK_PREFIX}:${pkg}:${id}`;

/** The package and ask a park target names, or null when it is not one. */
export function humanTargetOf(on: string): { package: string; id: string } | null {
  const m = /^human:([a-z][a-z0-9-]*\/[a-z][a-z0-9-]*):(\S+)$/.exec(on);
  return m ? { package: m[1]!, id: m[2]! } : null;
}

/** What the `human` step reads off the bag (`ctx.services.humanAsks`). */
export interface HumanAsks {
  /** The package that answers `human` here, as the last package write left
   *  it; undefined when none does. */
  provider(): HumanProvider | undefined;
  /** Why this run may not ask a package's people, or undefined: a run
   *  anyone may start, a run another strut launched with no person's
   *  credential, and the runs either started. */
  refusal(control: RunControl | undefined): string | undefined;
}

type Holder = { package: string; provides?: { human?: ProvidesHuman } };

/** The box's provider: the first package by name that names one. */
export function boxHumanProvider(packages: readonly Holder[]): HumanProvider | undefined {
  const first = [...packages].sort((a, b) => a.package.localeCompare(b.package)).find((p) => p.provides?.human);
  return first?.provides?.human ? { package: first.package, ...first.provides.human } : undefined;
}

/** Why these packages cannot be on one box together: two that answer
 *  `human`. `holders` in order: the ones here first, then the ones coming. */
export function humanProviderProblems(holders: readonly Holder[]): string[] {
  const [first, ...rest] = [...new Set(holders.filter((h) => h.provides?.human).map((h) => h.package))];
  return rest.length ? [`${rest.join(", ")} ${rest.length > 1 ? "answer" : "answers"} the human step (provides.human), which ${first} answers here already: one package does on a box`] : [];
}

/** Hand the provider's `ask` step one ask, as the run's person: with the
 *  run's own bag, behind the provider's own fence, in its own package. */
export async function askProvider(ctx: StepContext<any>, provider: HumanProvider, ask: HumanAsk): Promise<HumanAnswer> {
  const def = ctx.registry?.[provider.ask] as AnyStepDef | undefined;
  if (!def) throw new Error(`human: ${provider.package} answers the human step here, and its step ${provider.ask} is not on this strut server`);
  const { package: _caller, ...rest } = ctx;
  const out = await def.run(def.input.parse(ask), { ...rest, services: unfencedServicesOf(ctx.services), package: provider.package } as StepContext<unknown>);
  const parsed = humanAnswer.safeParse(out);
  if (!parsed.success) {
    throw new Error(`human: ${provider.ask} answered something that is not an ask's answer — ${parsed.error.issues.map((i) => `${i.path.join(".") || "answer"}: ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}

/** What `humanStart.start` answers: the ask the run it started will make,
 *  as the package's `ask` will be handed it. `existing`: a run started
 *  under the same `key` was still running, and that one is answered. */
export interface HumanStarted {
  workflow: string;
  runId: string;
  path: string;
  existing?: true;
}

/** The server's own starter (`ctx.services.humanStarts`, never on a
 *  package step's bag): `pkg` must answer `human` here and `caller` name a
 *  person. A package's fence binds it into the package's `humanStart`. */
export interface HumanStarts {
  start(pkg: string, caller: { actor?: string }, q: { workflow: string; task: string; key?: string }): Promise<HumanStarted>;
}

/** Work a person starts (`ctx.services.humanStart`): held by the package
 *  that answers `human` here, in a call with a person (the module comment). */
export interface HumanStart {
  /** Start a run of `workflow`, whose first step asks for `task`, as its
   *  owner. `key`: a run started under the same key and still running is
   *  answered instead of a second. */
  start(q: { workflow: string; task: string; key?: string }): Promise<HumanStarted>;
}

/**
 * The path of `flow`'s first step when it is the `human` step of `task`,
 * waiting on nothing, and every other step waits on it, directly or through
 * steps that do: nothing in the run happens before a person takes the work
 * up. Undefined otherwise. As the runner reads `depends`: a step without it
 * follows the step before it.
 */
export function firstAsk(flow: Pick<Flow, "name" | "steps">, task: string): string | undefined {
  const steps = flow.steps;
  const first = steps[0];
  if (!first || first.type !== "human" || first.config?.["task"] !== task) return undefined;
  const depsOf = (i: number): string[] => {
    const d = steps[i]!.depends;
    return d != null ? [d].flat() : i > 0 ? [steps[i - 1]!.id] : [];
  };
  if (depsOf(0).length) return undefined;
  const index = new Map(steps.map((s, i) => [s.id, i]));
  const waits = new Map<number, boolean>([[0, true]]);
  const waitsOnFirst = (i: number, seen: Set<number>): boolean => {
    const known = waits.get(i);
    if (known !== undefined) return known;
    if (seen.has(i)) return false;
    seen.add(i);
    const out = depsOf(i).some((id) => index.has(id) && waitsOnFirst(index.get(id)!, seen));
    waits.set(i, out);
    return out;
  };
  for (let i = 1; i < steps.length; i++) if (!waitsOnFirst(i, new Set())) return undefined;
  return `${flow.name}/${first.id}`;
}

// ── The kinds of work an app declares (`tasks:` in its app.yaml) ────────────
//
// An app's page takes and answers tasks through a package's worker steps
// (`worker: <package>` in its app.yaml), and the kinds of work it declares
// are that package's: handed to its `declare` step when the app is
// published, which says which fields an app may write and what a new one
// starts as.

/** What a publish did to the kinds of work its app declares. */
export interface DeclaredTaskTypes {
  /** Made, as the package makes a new one: an admin turns each on. */
  created: string[];
  /** Of this app's, the ones whose declared fields changed. */
  changed: string[];
}

/** What is wrong with the kinds of work an app declares, one line each: it
 *  names no package (`worker:`), that package is not the one that answers
 *  `human` here, or it names no `declare` step. `provider` is the box's.
 *  Empty when nothing is. */
export function packageTaskProblems(manifest: { worker?: string | undefined; tasks?: Record<string, unknown> | undefined }, provider: HumanProvider | undefined): string[] {
  if (!Object.keys(manifest.tasks ?? {}).length) return [];
  const pkg = manifest.worker;
  if (!pkg) return ["app.yaml: tasks: the kinds of work an app declares are a package's: name it (worker: <publisher>/<name>, the package that answers the human step here)"];
  if (provider?.package === pkg && provider.declare) return [];
  const why = provider?.package === pkg ? "it names no step that takes them (provides.human.declare)" : "it does not answer the human step here (provides.human)";
  return [`app.yaml: tasks: this app's work is ${pkg}'s (worker:), which takes no kinds of work an app declares: ${why}`];
}

/** Hand the kinds of work an app declares to its package's `declare` step.
 *  `run` runs one of its steps as strut's own call, in its package, and
 *  answers the step's output. */
export async function declareToPackage(
  run: (type: string, pkg: string, input: HumanDeclare) => Promise<unknown>,
  provider: HumanProvider | undefined,
  app: string,
  manifest: { title: string; worker?: string | undefined; tasks?: Record<string, unknown> | undefined },
): Promise<DeclaredTaskTypes> {
  const problems = packageTaskProblems(manifest, provider);
  if (problems.length) throw new Error(problems.join("; "));
  const step = provider!.declare!;
  const out = humanDeclared.safeParse(await run(step, provider!.package, { app, title: manifest.title, tasks: (manifest.tasks ?? {}) as HumanDeclare["tasks"] }));
  if (!out.success) throw new Error(`${step} answered something that is not { created, changed } — ${out.error.issues.map((i) => `${i.path.join(".") || "answer"}: ${i.message}`).join("; ")}`);
  return out.data;
}
