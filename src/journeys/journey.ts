/**
 * A JOURNEY (plans/app-journeys.md): one small YAML file — a one-line
 * `claim` and the `steps` a person takes — and where it is played, its
 * TARGET:
 *
 * - `app`: kept with an app (`journeys/<slug>.yaml`), played on a throwaway
 *   copy of strut (./copy.ts) in strut's own app host (./driver.ts).
 * - `web`: kept with something that is not an app here — a web app at a
 *   URL — and played in a plain browser page (./web-driver.ts, ./web.ts),
 *   a few verbs swapped (docs/apps.md "Web journeys").
 *
 * The caller says which, from where it read the file: nothing in the file
 * does. Pure: parsing and checking only, so `app/build`, `journeys/check`
 * and the runners read a file the same way.
 *
 * A step is one verb and its argument, `- tap: Scan book`; a verb that
 * takes none may be written bare, `- reload`.
 */
import yaml from "js-yaml";
import { z } from "zod";
import { graphSeedSchema } from "../graph-seed.js";

export type JourneyTarget = "app" | "web";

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

/** A web journey's persona (`personas.yaml`): how a fresh browser becomes
 *  them — a `link` that lands signed in (a path on one of the run's links),
 *  then `sign_in` steps — once per journey, the first time a session of
 *  theirs opens. Neither: signed out. */
export interface WebPersona {
  link?: { name?: string; path: string };
  sign_in?: JourneyStep[];
}

/** The web target's own persona: signed out. */
export const WEB_PERSONAS: Readonly<Record<string, WebPersona>> = { guest: {} };

export const VIEWPORTS = {
  phone: { width: 390, height: 844 },
  "small-phone": { width: 320, height: 568 },
  desktop: { width: 1280, height: 800 },
} as const;

/** Verbs a step may write bare, with no argument. */
const BARE: ReadonlySet<string> = new Set(["reload", "back"]);

const text = z.string().min(1);
/** A path on a link: `/members`, `/?key=dev`. */
const path = z.string().regex(/^\//, { message: "a path starts with /" });
const target = z.union([text, z.object({ text: text.optional(), selector: text.optional(), near: text.optional(), exact: z.boolean().optional() }).strict()]);
const record = z.record(z.string(), z.unknown());
const ms = z.number().int().min(0).max(60_000);

const tap = target;
const fill = z.object({ label: text.optional(), placeholder: text.optional(), selector: text.optional(), value: z.string() }).strict()
  .refine((f) => f.label || f.placeholder || f.selector, { message: "fill names its field: label, placeholder or selector" });
const press = z.union([text, z.object({ key: text, selector: text.optional() }).strict()]);
const wait = z.union([ms, text, z.object({ text: text.optional(), selector: text.optional(), ms: ms.optional() }).strict()]);
const scroll = z.union([z.enum(["down", "up"]), z.object({ selector: text.optional(), dy: z.number().optional() }).strict()]);
const reload = z.union([z.null(), z.literal(true)]);
const network = z.enum(["offline", "slow", "normal"]);
/** What an `expect` asks of the screen, on either target. */
const onScreen = {
  text: z.array(text).optional(),
  no_text: z.array(text).optional(),
  selector: z.array(text).optional(),
  debug: record.optional(),
  no_errors: z.boolean().optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
};

/** Each verb's argument in an APP journey. */
export const VERB_ARGS = {
  open: z.union([text, z.object({ app: text, input: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional() }).strict()]),
  tap,
  fill,
  press,
  wait,
  scroll,
  back: z.enum(["app", "host"]).nullable(),
  shoot: z.number().int().min(1).max(50),
  as: text,
  reload,
  network,
  expect: z.object({ app: text.optional(), ...onScreen }).strict(),
  check: z.object({ step: text.optional(), workflow: text.optional(), config: record.optional(), input: record.optional(), expect: record }).strict()
    .refine((c) => !!c.step !== !!c.workflow, { message: "check calls one step or one workflow: `step` or `workflow`" }),
  judge: text,
} satisfies Record<string, z.ZodType>;

/** Each verb's argument in a WEB journey: `open` a path on a link,
 *  `expect.url` where the page is, `check.run` a command where the app runs,
 *  `upload` a fixture; no camera (`shoot`) and no host (`back: host`). */
export const WEB_VERB_ARGS = {
  open: z.union([path, z.object({ link: text.optional(), path: path.optional() }).strict()]),
  tap,
  fill,
  press,
  wait,
  scroll,
  back: z.literal("app").nullable(),
  upload: z.object({ label: text.optional(), selector: text.optional(), file: text }).strict()
    .refine((u) => !!u.label !== !!u.selector, { message: "upload names its field: label or selector" }),
  as: text,
  reload,
  network,
  expect: z.object({ url: text.optional(), ...onScreen }).strict(),
  /** `expect`: dot paths into the command's output read as JSON, and `exit`, its exit code. */
  check: z.object({ run: text, expect: record }).strict(),
  judge: text,
} satisfies Record<string, z.ZodType>;

type AppVerb = keyof typeof VERB_ARGS;
type WebVerb = keyof typeof WEB_VERB_ARGS;
export type JourneyVerb = AppVerb | WebVerb;
const ARGS: Record<JourneyTarget, Record<string, z.ZodType>> = { app: VERB_ARGS, web: WEB_VERB_ARGS };

/** The verbs a target's journeys take. */
export function verbsOf(t: JourneyTarget): JourneyVerb[] {
  return Object.keys(ARGS[t]) as JourneyVerb[];
}

/** A verb's argument, as either target writes it. */
export type StepArg<V extends JourneyVerb> =
  | (V extends AppVerb ? z.infer<(typeof VERB_ARGS)[V]> : never)
  | (V extends WebVerb ? z.infer<(typeof WEB_VERB_ARGS)[V]> : never);

export type JourneyStep = { [V in JourneyVerb]: { verb: V; arg: StepArg<V>; index: number } }[JourneyVerb];

const journeyFields = {
  claim: text,
  layer: z.enum(["app", "e2e"]).default("app"),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
  tags: z.array(text).optional(),
  steps: z.array(z.unknown()).min(1),
};
const viewport = z.enum(["phone", "small-phone", "desktop"]);
const location = z.object({ latitude: z.number(), longitude: z.number() }).strict();

const appFile = z.object({
  ...journeyFields,
  as: text.default("worker"),
  viewport: viewport.default("phone"),
  seed: z.object({
    /** A kind of work: by name, as the server has it; or written here, `{ name, app, … }`. Handed to the package that answers `human` on the copy (its `provides.journey`). */
    task_types: z.array(z.union([text, z.object({ name: text }).passthrough()])).optional(),
    /** Workflows the copy holds besides the apps' own: `{ <name>: fixtures/<file>.yaml }`. */
    workflows: z.record(z.string(), text).optional(),
    files: z.record(z.string(), text).optional(),
    app_state: record.optional(),
    /** Nodes and edges in the copy's graph, as a fresh case's `start.graph` takes them (src/graph-seed.ts). */
    graph: graphSeedSchema.optional(),
    /** What each package the journey reaches sets up for it, `{ <publisher/name>: { … } }`: handed to
     *  the package's own steps as `ask` (`provides.journey`, ./package-seed.ts), and only it reads it. */
    packages: z.record(z.string().regex(/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/, "a package is named publisher/name"), z.record(z.string(), z.unknown())).optional(),
  }).strict().optional(),
  fakes: z.object({
    camera: z.union([z.literal("deny"), z.array(text)]).optional(),
    wallet: z.object({ balance: z.number().int().min(0).optional(), refuse: z.boolean().optional() }).strict().optional(),
    location: location.optional(),
  }).strict().optional(),
  apps: z.array(text).optional(),
}).strict();

const webFile = z.object({
  ...journeyFields,
  as: text.default("guest"),
  viewport: viewport.default("desktop"),
  /** A command run where the app runs before the journey: a reset, a fixture load. */
  seed: z.object({ run: text }).strict().optional(),
  fakes: z.object({ location: location.optional() }).strict().optional(),
}).strict();

type AppFile = z.infer<typeof appFile>;

export type Journey = Omit<AppFile, "steps" | "apps" | "seed"> & {
  /** The file's slug: `journeys/<name>.yaml`. */
  name: string;
  target: JourneyTarget;
  /** An app journey's seeds; a web journey's `run`. */
  seed?: NonNullable<AppFile["seed"]> & { run?: string };
  /** Every app it reaches — `apps` first, then each it opens or expects
   *  the host to show (after a hop) — all of them in its throwaway strut.
   *  None on the web target. */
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
 * that does not parse, an unknown key or verb (or one of the other
 * target's), a verb's argument of the wrong shape, a persona nobody
 * defined, a web journey's `{{ … }}` that is not a value. `personas` are
 * the names a folder adds to the target's own (`PERSONAS`, `WEB_PERSONAS`).
 */
export function parseJourney(source: string, name: string, opts: { personas?: readonly string[]; target?: JourneyTarget } = {}): Journey {
  const file = `journeys/${name}.yaml`;
  const t = opts.target ?? "app";
  let raw: unknown;
  try {
    raw = yaml.load(source);
  } catch (err) {
    throw new JourneyError(file, [`not YAML: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`]);
  }
  const parsed = (t === "web" ? webFile : appFile).safeParse(raw);
  if (!parsed.success) throw new JourneyError(file, parsed.error.issues.map(issueText));
  const personas = new Set([...Object.keys(t === "web" ? WEB_PERSONAS : PERSONAS), ...(opts.personas ?? [])]);
  const { steps, problems } = readSteps(parsed.data.steps, t);
  for (const s of steps) {
    if (s.verb === "as" && !personas.has(personaName(s.arg))) problems.push(`step ${s.index + 1}: no persona "${s.arg}" (${[...personas].join(", ")})`);
  }
  if (!personas.has(personaName(parsed.data.as))) problems.push(`as: no persona "${parsed.data.as}" (${[...personas].join(", ")})`);
  const seedRun = (parsed.data.seed as { run?: string } | undefined)?.run;
  if (seedRun) problems.push(...notValues(seedRun).map((v) => `seed.run: ${v}`));
  if (problems.length) throw new JourneyError(file, problems);
  if (t === "web") return { ...parsed.data, name, target: t, apps: [], steps };
  const data = parsed.data as AppFile;
  // The apps it reaches: opened, or expected on screen after a hop — the
  // app itself (`.`) aside.
  const opened = steps.flatMap((s) => (s.verb === "open" ? [openOf(s.arg).app] : s.verb === "expect" && "app" in s.arg && s.arg.app ? [s.arg.app] : []));
  return { ...data, name, target: t, apps: [...new Set([...(data.apps ?? []), ...opened])].filter((a) => a !== SELF), steps };
}

/** Read a list of steps as `t` writes them: each step, and every problem
 *  (`step N: …`). */
export function readSteps(raw: readonly unknown[], t: JourneyTarget): { steps: JourneyStep[]; problems: string[] } {
  const steps: JourneyStep[] = [];
  const problems: string[] = [];
  raw.forEach((s, i) => {
    const step = readStep(s, i, t);
    if (typeof step === "string") problems.push(`step ${i + 1}: ${step}`);
    else steps.push(step);
  });
  return { steps, problems };
}

const webPersonasFile = z.record(
  z.string(),
  z.object({
    link: z.object({ name: text.optional(), path }).strict().optional(),
    sign_in: z.array(z.unknown()).min(1).optional(),
  }).strict(),
);

/**
 * Read a web folder's `personas.yaml`: `{ <name>: { link?: { name?, path },
 * sign_in?: [steps] } }`, with `guest` (signed out) built in. Throws a
 * `JourneyError` naming every problem.
 */
export function parseWebPersonas(source: string): Record<string, WebPersona> {
  const file = "journeys/personas.yaml";
  let raw: unknown;
  try {
    raw = yaml.load(source) ?? {};
  } catch (err) {
    throw new JourneyError(file, [`not YAML: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`]);
  }
  const parsed = webPersonasFile.safeParse(raw);
  if (!parsed.success) throw new JourneyError(file, parsed.error.issues.map(issueText));
  const out: Record<string, WebPersona> = { ...WEB_PERSONAS };
  const problems: string[] = [];
  for (const [name, p] of Object.entries(parsed.data)) {
    if (name in WEB_PERSONAS) problems.push(`${name}: built in (signed out) — give yours another name`);
    if (name.includes("@")) problems.push(`${name}: a persona's name has no "@" (as: ${name.split("@")[0]}@2 is a second session of one person)`);
    const { steps, problems: bad } = readSteps(p.sign_in ?? [], "web");
    problems.push(...bad.map((b) => `${name}: sign_in ${b}`));
    for (const s of steps) if (s.verb === "as") problems.push(`${name}: sign_in step ${s.index + 1}: signing in switches to no one`);
    if (p.link) problems.push(...notValues(p.link.path).map((v) => `${name}: link.path: ${v}`));
    out[name] = { ...(p.link ? { link: p.link } : {}), ...(steps.length ? { sign_in: steps } : {}) };
  }
  if (problems.length) throw new JourneyError(file, problems);
  return out;
}

/** How a journey names the app it is kept with, whatever that is named
 *  (`open: .`): a starter template's journeys name no app. */
export const SELF = ".";

/** The journey with `.` read as `app`, the app it is played for. */
export function withSelf(j: Journey, app: string): Journey {
  const self = (a: string) => (a === SELF ? app : a);
  const steps = j.steps.map((s): JourneyStep => {
    if (s.verb === "open") return { ...s, arg: typeof s.arg === "string" ? self(s.arg) : "app" in s.arg ? { ...s.arg, app: self(s.arg.app) } : s.arg };
    if (s.verb === "expect" && "app" in s.arg && s.arg.app) return { ...s, arg: { ...s.arg, app: self(s.arg.app) } };
    return s;
  });
  return { ...j, steps };
}

/** One step as written → its verb and argument, or why it is not one. */
function readStep(s: unknown, index: number, t: JourneyTarget): JourneyStep | string {
  const args = ARGS[t];
  if (typeof s === "string") {
    if (!(s in args)) return unknownVerb(s, t);
    if (!BARE.has(s)) return `"${s}" needs an argument`;
    return { verb: s, arg: null, index } as JourneyStep;
  }
  if (!s || typeof s !== "object" || Array.isArray(s)) return "a step is one verb and its argument, e.g. `- tap: Start`";
  const keys = Object.keys(s);
  if (keys.length !== 1) return `a step is ONE verb, got ${keys.length ? keys.join(", ") : "none"}`;
  const verb = keys[0]!;
  if (!(verb in args)) return unknownVerb(verb, t);
  const arg = args[verb]!.safeParse((s as Record<string, unknown>)[verb]);
  if (!arg.success) return `${verb}: ${arg.error.issues.map(issueText).join("; ")}`;
  if (t === "web") {
    const bad = notValues(arg.data);
    if (bad.length) return `${verb}: ${bad.join("; ")}`;
  }
  return { verb, arg: arg.data, index } as JourneyStep;
}

function unknownVerb(v: string, t: JourneyTarget): string {
  const other: JourneyTarget = t === "web" ? "app" : "web";
  const where = v in ARGS[other] ? `"${v}" is not in ${t === "web" ? "a web" : "an app"} journey` : `unknown verb "${v}"`;
  return `${where} (${verbsOf(t).join(", ")})`;
}

function issueText(i: { path: PropertyKey[]; message: string }): string {
  return i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message;
}

/** An app journey's `open`: the app and the input it opens with. */
export function openOf(arg: StepArg<"open">): { app: string; input?: Record<string, string> } {
  if (typeof arg === "string") return { app: arg };
  if (!("app" in arg)) throw new Error("an app journey opens an app: `open: <app>` or `{ app, input }`");
  return { app: arg.app, ...(arg.input ? { input: Object.fromEntries(Object.entries(arg.input).map(([k, v]) => [k, String(v)])) } : {}) };
}

/** A web journey's `open`: the link, `main` unless it names another, and the path on it. */
export function webOpenOf(arg: StepArg<"open">, main: string): { link: string; path: string } {
  if (typeof arg === "string") return { link: main, path: arg };
  if ("app" in arg) throw new Error("a web journey opens a path: `open: /path` or `{ link, path }`");
  return { link: arg.link ?? main, path: arg.path ?? "/" };
}

/** A step as a person reads it in a report: `tap: Scan book`. */
export function stepLabel(s: JourneyStep): string {
  if (s.arg === null) return s.verb;
  return `${s.verb}: ${typeof s.arg === "object" ? JSON.stringify(s.arg) : String(s.arg)}`;
}

/** The fixture files a journey names, relative to `journeys/`: the fake
 *  camera's photos, seeded files and workflows, and what it uploads. */
export function fixturesOf(j: Pick<Journey, "fakes" | "seed" | "steps">): string[] {
  const camera = Array.isArray(j.fakes?.camera) ? j.fakes.camera : [];
  const uploads = j.steps.flatMap((s) => (s.verb === "upload" ? [s.arg.file] : []));
  return [...new Set([...camera, ...Object.values(j.seed?.files ?? {}), ...Object.values(j.seed?.workflows ?? {}), ...uploads])];
}

/** A persona as a step names it: `worker`, or `worker@2` — a second
 *  session of the same person (two devices). */
export function personaName(as: string): string {
  return as.replace(/@\d+$/, "");
}

// ── Values (web journeys) ──────────────────────────────────────────────────
// A web journey writes two values into its strings: `{{ run }}`, unique to
// each play (an email, a name a second play must not collide with), and
// `{{ env.NAME }}`, read where the app runs — so a value the app's setup
// makes is never written in the file.

const VALUE = /\{\{\s*([^{}]*?)\s*\}\}/g;
const ENV = /^env\.([A-Za-z_][A-Za-z0-9_]*)$/;

/** What a play fills a web journey's values with. */
export interface JourneyValues {
  run: string;
  env: Record<string, string>;
}

/** The `{{ … }}` in `x` that are not values, each with why. */
function notValues(x: unknown): string[] {
  return stringsIn(x)
    .flatMap((s) => [...s.matchAll(VALUE)])
    .filter((m) => m[1] !== "run" && !ENV.test(m[1]!))
    .map((m) => `${m[0]} is not a value ({{ run }}, {{ env.NAME }})`);
}

/** The environment variables `x` reads (`{{ env.NAME }}`), each once. */
export function envNames(x: unknown): string[] {
  const names = stringsIn(x).flatMap((s) => [...s.matchAll(VALUE)].flatMap((m) => ENV.exec(m[1]!)?.slice(1, 2) ?? []));
  return [...new Set(names)];
}

/** `x` with its values filled in; a value `v` lacks is left as written. */
export function withValues<T>(x: T, v: JourneyValues): T {
  return mapStrings(x, (s) =>
    s.replace(VALUE, (all, inner: string) => {
      if (inner === "run") return v.run;
      const env = ENV.exec(inner)?.[1];
      return env !== undefined && v.env[env] !== undefined ? v.env[env] : all;
    }),
  ) as T;
}

function stringsIn(x: unknown): string[] {
  const out: string[] = [];
  mapStrings(x, (s) => (out.push(s), s));
  return out;
}

function mapStrings(x: unknown, f: (s: string) => string): unknown {
  if (typeof x === "string") return f(x);
  if (Array.isArray(x)) return x.map((y) => mapStrings(y, f));
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, mapStrings(y, f)]));
  return x;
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
