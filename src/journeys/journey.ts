/**
 * A JOURNEY (plans/app-journeys.md): one small YAML file kept with an app,
 * `journeys/<slug>.yaml`, that says what a person can do with it — a
 * one-line `claim` and the `steps` that show it. The runner plays it
 * (./play.ts) on a throwaway copy of strut (./copy.ts) in strut's own app
 * host (./driver.ts). Pure: parsing and checking only, so `app/build` and
 * the runner read a file the same way.
 *
 * A step is one verb and its argument, `- tap: Scan book`; a verb that
 * takes none may be written bare, `- reload`.
 */
import yaml from "js-yaml";
import { z } from "zod";

/** The test people every throwaway strut holds (an app may add its own in
 *  `journeys/personas.yaml`): an actor each, and the task types they are
 *  granted from the journey's `seed`. */
export const PERSONAS = {
  worker: { actor: "journey-worker", invited: true },
  "new-worker": { actor: "journey-new-worker", invited: true },
  uninvited: { actor: "journey-uninvited", invited: false },
  reviewer: { actor: "journey-reviewer", invited: false },
  admin: { actor: "journey-admin", invited: false },
} as const satisfies Record<string, Persona>;

export interface Persona {
  actor: string;
  /** Granted the journey's seeded task types. */
  invited: boolean;
}

export const VIEWPORTS = {
  phone: { width: 390, height: 844 },
  "small-phone": { width: 320, height: 568 },
  desktop: { width: 1280, height: 800 },
} as const;

export const JOURNEY_VERBS = [
  "open", "tap", "fill", "press", "wait", "scroll", "back", "shoot", "as", "reload", "network", "expect", "check", "judge", "ai",
] as const;
export type JourneyVerb = (typeof JOURNEY_VERBS)[number];

/** Verbs a step may write bare, with no argument. */
const BARE: ReadonlySet<JourneyVerb> = new Set(["reload", "back"]);

const text = z.string().min(1);
const target = z.union([text, z.object({ text: text.optional(), selector: text.optional(), near: text.optional(), exact: z.boolean().optional() }).strict()]);
const record = z.record(z.string(), z.unknown());

/** Each verb's argument. */
export const VERB_ARGS = {
  open: z.union([text, z.object({ app: text, input: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional() }).strict()]),
  tap: target,
  fill: z.object({ label: text.optional(), placeholder: text.optional(), selector: text.optional(), value: z.string() }).strict()
    .refine((f) => f.label || f.placeholder || f.selector, { message: "fill names its field: label, placeholder or selector" }),
  press: z.union([text, z.object({ key: text, selector: text.optional() }).strict()]),
  wait: z.union([z.number().int().min(0).max(60_000), text, z.object({ text: text.optional(), selector: text.optional(), ms: z.number().int().min(0).max(60_000).optional() }).strict()]),
  scroll: z.union([z.enum(["down", "up"]), z.object({ selector: text.optional(), dy: z.number().optional() }).strict()]),
  back: z.enum(["app", "host"]).nullable(),
  shoot: z.number().int().min(1).max(50),
  as: text,
  reload: z.union([z.null(), z.literal(true)]),
  network: z.enum(["offline", "slow", "normal"]),
  expect: z.object({
    app: text.optional(),
    text: z.array(text).optional(),
    no_text: z.array(text).optional(),
    selector: z.array(text).optional(),
    debug: record.optional(),
    no_errors: z.boolean().optional(),
    timeoutMs: z.number().int().positive().max(120_000).optional(),
  }).strict(),
  check: z.object({ step: text.optional(), workflow: text.optional(), config: record.optional(), input: record.optional(), expect: record }).strict()
    .refine((c) => !!c.step !== !!c.workflow, { message: "check calls one step or one workflow: `step` or `workflow`" }),
  judge: text,
  ai: text,
} satisfies Record<JourneyVerb, z.ZodType>;

export type JourneyStep = { [V in JourneyVerb]: { verb: V; arg: z.infer<(typeof VERB_ARGS)[V]>; index: number } }[JourneyVerb];

const fileSchema = z.object({
  claim: text,
  layer: z.enum(["app", "e2e"]).default("app"),
  as: text.default("worker"),
  viewport: z.enum(["phone", "small-phone", "desktop"]).default("phone"),
  seed: z.object({
    /** A task type: by name, copied from the server; or written here, `{ name, app, … }` as `PUT /tasks/types/:name` takes it. */
    task_types: z.array(z.union([text, z.object({ name: text }).passthrough()])).optional(),
    /** Workflows the copy holds besides the apps' own: `{ <name>: fixtures/<file>.yaml }`. */
    workflows: z.record(z.string(), text).optional(),
    files: z.record(z.string(), text).optional(),
    app_state: record.optional(),
    graph: z.array(record).optional(),
  }).strict().optional(),
  fakes: z.object({
    camera: z.union([z.literal("deny"), z.array(text)]).optional(),
    wallet: z.object({ balance: z.number().int().min(0).optional(), refuse: z.boolean().optional() }).strict().optional(),
    location: z.object({ latitude: z.number(), longitude: z.number() }).strict().optional(),
  }).strict().optional(),
  apps: z.array(text).optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
  tags: z.array(text).optional(),
  steps: z.array(z.unknown()).min(1),
}).strict();

export type Journey = Omit<z.infer<typeof fileSchema>, "steps" | "apps"> & {
  /** The file's slug: `journeys/<name>.yaml`. */
  name: string;
  /** Every app it reaches — `apps` first, then each it opens or expects
   *  the host to show (after a hop) — all of them in its throwaway strut. */
  apps: string[];
  steps: JourneyStep[];
};

/** A journey file that does not read: each problem with where it is. */
export class JourneyError extends Error {
  constructor(readonly file: string, readonly problems: string[]) {
    super(`${file}: ${problems.join("; ")}`);
  }
}

/**
 * Read a journey file. Throws a `JourneyError` naming every problem: YAML
 * that does not parse, an unknown key or verb, a verb's argument of the
 * wrong shape, a persona nobody defined. `personas` are the names an app
 * adds to `PERSONAS`.
 */
export function parseJourney(source: string, name: string, opts: { personas?: readonly string[] } = {}): Journey {
  const file = `journeys/${name}.yaml`;
  let raw: unknown;
  try {
    raw = yaml.load(source);
  } catch (err) {
    throw new JourneyError(file, [`not YAML: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`]);
  }
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) throw new JourneyError(file, parsed.error.issues.map(issueText));
  const personas = new Set([...Object.keys(PERSONAS), ...(opts.personas ?? [])]);
  const problems: string[] = [];
  const steps: JourneyStep[] = [];
  parsed.data.steps.forEach((s, i) => {
    const step = readStep(s, i);
    if (typeof step === "string") return void problems.push(`step ${i + 1}: ${step}`);
    if (step.verb === "as" && !personas.has(personaName(step.arg))) problems.push(`step ${i + 1}: no persona "${step.arg}" (${[...personas].join(", ")})`);
    steps.push(step);
  });
  if (!personas.has(personaName(parsed.data.as))) problems.push(`as: no persona "${parsed.data.as}" (${[...personas].join(", ")})`);
  if (problems.length) throw new JourneyError(file, problems);
  // The apps it reaches: opened, or expected on screen after a hop — the
  // app itself (`.`) aside.
  const opened = steps.flatMap((s) => (s.verb === "open" ? [openOf(s.arg).app] : s.verb === "expect" && s.arg.app ? [s.arg.app] : []));
  return { ...parsed.data, name, apps: [...new Set([...(parsed.data.apps ?? []), ...opened])].filter((a) => a !== SELF), steps };
}

/** How a journey names the app it is kept with, whatever that is named
 *  (`open: .`): a starter template's journeys name no app. */
export const SELF = ".";

/** The journey with `.` read as `app`, the app it is played for. */
export function withSelf(j: Journey, app: string): Journey {
  const self = (a: string) => (a === SELF ? app : a);
  const steps = j.steps.map((s): JourneyStep => {
    if (s.verb === "open") return { ...s, arg: typeof s.arg === "string" ? self(s.arg) : { ...s.arg, app: self(s.arg.app) } };
    if (s.verb === "expect" && s.arg.app) return { ...s, arg: { ...s.arg, app: self(s.arg.app) } };
    return s;
  });
  return { ...j, steps };
}

/** One step as written → its verb and argument, or why it is not one. */
function readStep(s: unknown, index: number): JourneyStep | string {
  if (typeof s === "string") {
    if (!BARE.has(s as JourneyVerb)) return isVerb(s) ? `"${s}" needs an argument` : `unknown verb "${s}" (${JOURNEY_VERBS.join(", ")})`;
    return { verb: s, arg: null, index } as JourneyStep;
  }
  if (!s || typeof s !== "object" || Array.isArray(s)) return "a step is one verb and its argument, e.g. `- tap: Start`";
  const keys = Object.keys(s);
  if (keys.length !== 1) return `a step is ONE verb, got ${keys.length ? keys.join(", ") : "none"}`;
  const verb = keys[0]!;
  if (!isVerb(verb)) return `unknown verb "${verb}" (${JOURNEY_VERBS.join(", ")})`;
  const arg = VERB_ARGS[verb].safeParse((s as Record<string, unknown>)[verb]);
  if (!arg.success) return `${verb}: ${arg.error.issues.map(issueText).join("; ")}`;
  return { verb, arg: arg.data, index } as JourneyStep;
}

function isVerb(v: string): v is JourneyVerb {
  return (JOURNEY_VERBS as readonly string[]).includes(v);
}

function issueText(i: { path: PropertyKey[]; message: string }): string {
  return i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message;
}

/** An `open`'s app and the input it opens with. */
export function openOf(arg: z.infer<typeof VERB_ARGS.open>): { app: string; input?: Record<string, string> } {
  if (typeof arg === "string") return { app: arg };
  return { app: arg.app, ...(arg.input ? { input: Object.fromEntries(Object.entries(arg.input).map(([k, v]) => [k, String(v)])) } : {}) };
}

/** A step as a person reads it in a report: `tap: Scan book`. */
export function stepLabel(s: JourneyStep): string {
  if (s.arg === null) return s.verb;
  return `${s.verb}: ${typeof s.arg === "object" ? JSON.stringify(s.arg) : String(s.arg)}`;
}

/** The fixture files a journey names, relative to `journeys/`. */
export function fixturesOf(j: Journey): string[] {
  const camera = Array.isArray(j.fakes?.camera) ? j.fakes.camera : [];
  return [...new Set([...camera, ...Object.values(j.seed?.files ?? {}), ...Object.values(j.seed?.workflows ?? {})])];
}

/** A persona as a step names it: `worker`, or `worker@2` — a second
 *  session of the same person (two devices). */
export function personaName(as: string): string {
  return as.replace(/@\d+$/, "");
}

/** The value at a dot path (`types.book-scan-page.spentSats`): a key with
 *  dots in it is matched whole; in a list, a segment that is not an index
 *  picks the item whose `name`, `type` or `id` is that segment. */
export function atPath(value: unknown, path: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    const [head, ...rest] = path.split(".");
    const item = /^\d+$/.test(head!) ? value[Number(head)] : value.find((v) => v && typeof v === "object" && [v.name, v.type, v.id].includes(head));
    return rest.length ? atPath(item, rest.join(".")) : item;
  }
  const o = value as Record<string, unknown>;
  if (path in o) return o[path];
  const parts = path.split(".");
  for (let i = parts.length - 1; i > 0; i--) {
    const head = parts.slice(0, i).join(".");
    if (head in o) return atPath(o[head], parts.slice(i).join("."));
  }
  return undefined;
}
