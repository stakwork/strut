import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerStrutResolver } from "../strut-resolver.js";
import { hashedUrl } from "../strut-resolve-hook.js";
import type { AnyStepDef, StepRegistry } from "../core.js";
import { parseStepRef } from "../step-ref.js";
import { formatStepLint, lintStepSource } from "../step-lint.js";
import { fenceStep, holdStep, type Fence } from "../packages/fence.js";
import type { SandboxedSteps } from "../step-runner.js";

/** Where a registered step type came from. */
export type StepSource = "core" | "lib" | "custom";

/** Map of step type name → its source tier. */
export type StepSources = Record<string, StepSource>;

/** Result of building the registry: the registry itself plus a parallel
 *  map recording where each step was loaded from. */
export interface RegistryBundle {
  registry: StepRegistry;
  sources: StepSources;
  /** Container mode: a step is missing because its sandbox gave no answer, so
   *  building again may find it. One whose own code fails is no such step. */
  unanswered?: boolean;
}

/** Where a PINNED step version's importable source lives, the content hash
 *  of that version, and the package it came from (whose fence it runs
 *  behind) — `WorkspaceStore.materializeStepVersion`. */
export type StepVersionLoader = (name: string, version: string) => Promise<{ path: string; hash: string; upstream?: Fence }>;

export interface ResolvedStep {
  def: AnyStepDef;
  /** Set when the reference pinned a version (`type@vN`): the label and the
   *  content hash of the version that will run. */
  version?: string;
  hash?: string;
}

/** The registry's pin support, hung on the registry record as a
 *  NON-ENUMERABLE property: `Object.keys(registry)` (the /steps listing,
 *  `agentTools` globs) never sees it, and a registry built without a loader
 *  (an in-code `createRegistry`, a test fake) simply cannot pin. */
const PINS: unique symbol = Symbol.for("strut.pins");
interface Pins {
  load: StepVersionLoader;
  cache: Map<string, Promise<ResolvedStep>>;
  /** Container mode: a pinned version's stand-in, as an active step's. */
  sandboxed?: SandboxedSteps;
}
type PinnableRegistry = StepRegistry & { [PINS]?: Pins };

/** The steps that stand at another version than the active one, on a branch's
 *  view of a registry (`withStepsAt`). Non-enumerable, as PINS. */
const AT: unique symbol = Symbol.for("strut.at");
type ViewRegistry = StepRegistry & { [AT]?: Map<string, ResolvedStep> };

/** Why each custom step that didn't load didn't, in container mode, where
 *  strut never imports one to ask (`loadErrorOf`). Non-enumerable, as PINS. */
const LOAD_ERRORS: unique symbol = Symbol.for("strut.loadErrors");
type ErrorsRegistry = StepRegistry & { [LOAD_ERRORS]?: Record<string, string> };

/** Container mode: why the custom step `name` didn't load into `registry`
 *  (its import error, read in a sandbox), or undefined when the registry
 *  doesn't know (local mode: `stepLoadError` imports the file to ask). */
export function loadErrorOf(registry: StepRegistry, name: string): string | undefined {
  const errors = (registry as ErrorsRegistry)[LOAD_ERRORS];
  if (!errors) return undefined;
  return errors[name] ?? "it did not appear in the registry: check it imports only 'strut' and has a valid defineStep default export";
}

/**
 * Look a step reference up: a bare type is the registry entry (the active
 * version, as always; on a branch's view, the version it names, which the
 * answer then says); `type@vN` loads that version through the registry's
 * loader — once per registry, cached forever, since a published version is
 * immutable. Null when the bare type is unknown. A pin the registry cannot
 * honor (no loader, a core/lib type, a version that does not exist) THROWS
 * with the reason — silently running the active version instead would be
 * exactly the substitution a pin exists to prevent.
 */
export async function resolveStep(registry: StepRegistry, ref: string): Promise<ResolvedStep | null> {
  const { type, version } = parseStepRef(ref);
  if (!version) {
    const def = registry[ref];
    return (registry as ViewRegistry)[AT]?.get(ref) ?? (def ? { def } : null);
  }
  const pins = (registry as PinnableRegistry)[PINS];
  if (!pins) throw new Error(`Cannot pin "${ref}": this registry has no step versions (only custom steps are versioned)`);
  let pending = pins.cache.get(ref);
  if (!pending) {
    pending = (async () => {
      const { path, hash, upstream } = await pins.load(type, version);
      await warnPastServices(path, ref);
      // Container mode: a version's code runs in the sandbox, as an active
      // one's; a package's, behind its fence, in this process.
      const def = upstream ? fenceStep(await importStepDef(path), upstream) : pins.sandboxed ? await sandboxedStep(pins.sandboxed, path) : holdStep(await importStepDef(path));
      return { def, version, hash };
    })();
    pins.cache.set(ref, pending);
    // A failed load is not cached: a version published a moment later loads.
    pending.catch(() => pins.cache.delete(ref));
  }
  const found = await pending;
  // Also answer a plain `registry["type@vN"]` from now on (still hidden
  // from `Object.keys`): the sync lookups — validate, the agent's tool
  // building — see a pin that has been resolved once. On the registry asked:
  // a branch's view of one shares its cache.
  Object.defineProperty(registry, ref, { value: found.def, enumerable: false, configurable: true });
  return found;
}

/** A copy of `registry` in which each step of `at` is that version of it,
 *  under its bare type: a branch's view (src/branch-versions.ts). */
export function withStepsAt(registry: StepRegistry, at: Map<string, ResolvedStep>): StepRegistry {
  const out = Object.defineProperties({}, Object.getOwnPropertyDescriptors(registry)) as StepRegistry;
  for (const [type, step] of at) out[type] = step.def;
  Object.defineProperty(out, AT, { value: at, enumerable: false, configurable: true });
  return out;
}

/** Give a registry a version loader (see `resolveStep`). */
export function withStepVersions(registry: StepRegistry, sources: StepSources, load: StepVersionLoader, sandboxed?: SandboxedSteps): StepRegistry {
  registerStrutResolver(); // an archived version `import "strut"`s like an active one
  const pins: Pins = {
    ...(sandboxed ? { sandboxed } : {}),
    cache: new Map(),
    load: async (name, version) => {
      const tier = sources[name];
      if (tier && tier !== "custom") throw new Error(`Cannot pin "${name}@${version}": "${name}" is a ${tier} step, which has no versions`);
      return load(name, version);
    },
  };
  Object.defineProperty(registry, PINS, { value: pins, enumerable: false, configurable: true });
  return registry;
}

// ── Built-in core steps (always available) ─────────────────────────────────

import http from "./core/http.js";
import ifStep from "./core/if.js";
import loop from "./core/loop.js";
import foreach from "./core/foreach.js";
import subflow from "./core/subflow.js";
import log from "./core/log.js";
import llm from "./core/llm.js";
import agent from "./core/agent.js";
import image from "./core/image.js";
import decide from "./core/decide.js";
import wait from "./core/wait.js";
import human from "./core/human.js";
import pack from "./core/pack.js";
import exec from "./core/exec.js";
import deliver from "./core/deliver.js";

const CORE_STEPS: StepRegistry = {
  http,
  if: ifStep,
  loop,
  foreach,
  subflow,
  log,
  llm,
  agent,
  image,
  decide,
  wait,
  human,
  pack,
  exec,
  deliver,
};

export const CORE_STEP_TYPES = Object.freeze(Object.keys(CORE_STEPS));

/** Directory containing built-in lib steps, resolved relative to this file. */
export const LIB_DIR = join(dirname(fileURLToPath(import.meta.url)), "lib");

/** Directory containing built-in core steps, resolved relative to this file. */
export const CORE_DIR = join(dirname(fileURLToPath(import.meta.url)), "core");

/**
 * Read a step's source code from disk. Resolves core, built-in lib, and
 * workspace custom steps (trying both `.ts` and `.js` so it works whether
 * strut runs from source via tsx or from a compiled build). Returns the
 * code plus which tier it came from, or `null` when no file is found.
 *
 * In-code steps injected via `createRegistry([...])` have no on-disk file —
 * those carry their source on the step def itself (`AnyStepDef.source`) and
 * are handled by the caller before falling back to this.
 */
export async function readStepSourceFromDisk(
  type: string,
  customDir: string,
): Promise<{ code: string; origin: StepSource } | null> {
  const parts = type.split("/");
  const leaf = parts.at(-1)!;
  const nested = parts.slice(0, -1);

  const candidates: Array<{ base: string; origin: StepSource }> = [];
  if (CORE_STEP_TYPES.includes(type)) {
    candidates.push({ base: join(CORE_DIR, type), origin: "core" });
  }
  candidates.push({ base: join(LIB_DIR, ...nested, leaf), origin: "lib" });
  candidates.push({
    base: join(customDir, ...nested, leaf),
    origin: "custom",
  });

  for (const { base, origin } of candidates) {
    for (const ext of [".ts", ".js"]) {
      try {
        return { code: await readFile(base + ext, "utf-8"), origin };
      } catch {
        // try next
      }
    }
  }
  return null;
}

// ── Auto-discovery ─────────────────────────────────────────────────────────

/**
 * Recursively find all .ts/.js files in a directory.
 */
async function findStepFiles(dir: string): Promise<string[]> {
  const files: string[] = [];

  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return files; // directory doesn't exist
  }

  const { stat } = await import("node:fs/promises");

  for (const name of entries) {
    const fullPath = join(dir, name);
    const st = await stat(fullPath);
    if (st.isDirectory()) {
      const nested = await findStepFiles(fullPath);
      files.push(...nested);
    } else if (
      st.isFile() &&
      (name.endsWith(".ts") || name.endsWith(".js")) &&
      !name.startsWith("_") &&
      !name.endsWith(".d.ts") &&
      !name.endsWith(".test.ts") &&
      !name.endsWith(".spec.ts")
    ) {
      files.push(fullPath);
    }
  }

  return files;
}

/**
 * Derive a step type name from a file path relative to its base directory.
 *
 * - `lib/github/fetch-prs.ts` → `"github/fetch-prs"`
 * - `custom/my-scorer.ts` → `"my-scorer"`
 * - `custom/utils/parse-diff.ts` → `"utils/parse-diff"`
 */
function stepNameFromPath(filePath: string, baseDir: string): string {
  const rel = relative(baseDir, filePath);
  // Remove extension
  const withoutExt = rel.replace(/\.(ts|js)$/, "");
  // Normalize separators
  return withoutExt.split(/[/\\]/).join("/");
}

/** A WORKSPACE step whose source reaches past `ctx.services` (src/step-lint.ts:
 *  a direct child_process / fs / net import, a `process.env` read, the global
 *  fetch) is named once per file version on stderr when the registry loads it
 *  — whoever put it on disk (a seed, `POST /steps`, an install; the
 *  builder's own door refuses the same at publish). Warn-only today; this is
 *  where a later strut refuses to load it. Static, so it holds on every
 *  loader: Node's own type stripping and tsx (which loads a `.ts` file with
 *  no package.json beside it as CommonJS, past any ESM resolve hook). Lib
 *  steps are strut's own and are not checked here. */
const warnedPastServices = new Map<string, number>();
async function warnPastServices(filePath: string, name: string): Promise<void> {
  let mtime = 0;
  let source: string;
  try {
    mtime = (await stat(filePath)).mtimeMs;
    source = await readFile(filePath, "utf8");
  } catch {
    return;
  }
  if (warnedPastServices.get(filePath) === mtime) return;
  warnedPastServices.set(filePath, mtime);
  const findings = lintStepSource(source);
  if (!findings.length) return;
  console.warn(
    `[steps] ${name} (${filePath}) reaches past ctx.services — a custom step gets the shell, files, the network and credentials through ctx.services (shell, artifacts, http, secrets); a later strut refuses to load it:\n${formatStepLint(findings)}`,
  );
}

/**
 * Dynamically import a step definition file under its hashed URL
 * (strut-resolve-hook.ts), so that re-publishing a step or a helper it
 * imports and rebuilding the registry actually re-imports the new source
 * instead of serving the stale cached module. Unchanged files keep a stable
 * URL (no churn).
 */
async function loadStepFile(filePath: string): Promise<AnyStepDef | null> {
  try {
    const mod = await import(await hashedUrl(pathToFileURL(filePath)));
    const def = mod.default ?? mod;
    if (def && typeof def === "object" && "type" in def && "run" in def) {
      return def as AnyStepDef;
    }
    return null;
  } catch (err) {
    console.warn(`Warning: failed to load step from ${filePath}:`, err);
    return null;
  }
}

/** One file's stand-in in container mode, or its import error thrown. */
async function sandboxedStep(sandboxed: SandboxedSteps, filePath: string): Promise<AnyStepDef> {
  const url = await hashedUrl(pathToFileURL(filePath));
  const got = (await sandboxed.define([url])).get(url)!;
  if ("error" in got) throw new Error(got.error);
  return sandboxed.standIn(got, url);
}

/** Import a step file, throwing on failure — for a PINNED version, whose
 *  load error is the step's error (the discovery loader above stays quiet:
 *  a broken active step simply doesn't exist). */
export async function importStepDef(filePath: string): Promise<AnyStepDef> {
  const mod = await import(await hashedUrl(pathToFileURL(filePath)));
  const def = mod.default ?? mod;
  if (def && typeof def === "object" && "type" in def && "run" in def) return def as AnyStepDef;
  throw new Error(`${filePath}: no valid default export — expected \`export default defineStep({ type, input, output, run })\``);
}

/**
 * Import a step file the way registry discovery does, but return the failure
 * as a MESSAGE instead of a console warning. `null` means the file imports
 * cleanly and default-exports a valid step def. This is the authoring loop's
 * §5.3.4 guard: `loadStepFile` fails silently (a broken step simply doesn't
 * exist), so publish paths call this to hand the error back to the author.
 */
export async function stepLoadError(filePath: string): Promise<string | null> {
  try {
    const mod = await import(`${await hashedUrl(pathToFileURL(filePath))}&strict`);
    const def = mod.default ?? mod;
    if (def && typeof def === "object" && "type" in def && "run" in def) {
      return null;
    }
    return `no valid default export — expected \`export default defineStep({ type, input, output, run })\``;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Import a step file as discovery does and say which type it defines, or
 *  why it does not load — a package install's trial load, before anything
 *  is written (plans/marketplace.md §12 step 6). */
export async function stepFileType(filePath: string): Promise<{ type: string } | { error: string }> {
  try {
    const mod = await import(`${await hashedUrl(pathToFileURL(filePath))}&strict`);
    const def = mod.default ?? mod;
    if (def && typeof def === "object" && "type" in def && "run" in def) return { type: String(def.type) };
    return { error: "no valid default export — expected `export default defineStep({ type, input, output, run })`" };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Build the complete step registry by merging core steps (statically
 * imported) with lib steps (dynamically imported from `src/steps/lib/`)
 * and custom steps (dynamically imported from `customDir` — the directory
 * `WorkspaceStore.materializeCustomSteps()` returns; omit for core+lib only).
 *
 * Resolution order: core/ → lib/ → custom/. Higher tiers cannot shadow
 * lower ones — a name collision is skipped with a warning.
 *
 * Lib and custom step *files* are loaded with dynamic `import()` at
 * build time (cheap: just schema + metadata). Their heavy SDK deps must
 * be `await import()`-ed inside `run()` so they only load when a step
 * actually executes — see AGENTS.md "Lib step dependency convention".
 *
 * Returns both the registry and a parallel `sources` map so callers can
 * report which tier each step came from without guessing from the name.
 */
export async function buildRegistry(
  customDir?: string,
  opts?: {
    loadVersion?: StepVersionLoader;
    /** Custom steps whose active version came from a package, by type: each
     *  runs behind its package's fence (src/packages/fence.ts). */
    fences?: Record<string, Fence>;
    /** Container mode (plans/agent-containers.md §5): no custom step is
     *  imported here. Each is a stand-in built from its definition, read in
     *  a sandbox, whose code runs in the run's sandbox (src/step-runner.ts).
     *  A package's step, behind its fence, is imported here as before. */
    sandboxed?: SandboxedSteps;
  },
): Promise<RegistryBundle> {
  // Custom steps `import "strut"`; make that resolve to this strut wherever the workspace lives.
  registerStrutResolver();
  const registry: StepRegistry = { ...CORE_STEPS };
  const sources: StepSources = {};
  let unanswered = false;

  for (const name of Object.keys(CORE_STEPS)) {
    sources[name] = "core";
  }

  await loadStepsFrom(LIB_DIR, registry, sources, "lib");

  if (customDir) {
    if (opts?.sandboxed) {
      const loaded = await loadSandboxed(customDir, registry, sources, opts.sandboxed, new Set(Object.keys(opts.fences ?? {})));
      Object.defineProperty(registry, LOAD_ERRORS, { value: loaded.errors, enumerable: false, configurable: true });
      unanswered = loaded.unanswered;
    } else await loadStepsFrom(customDir, registry, sources, "custom");
    for (const [name, fence] of Object.entries(opts?.fences ?? {})) {
      if (sources[name] === "custom") registry[name] = fenceStep(registry[name]!, fence);
    }
    // Every other custom step: behind what only strut's own steps hold (src/packages/fence.ts `holdStep`).
    for (const name of Object.keys(registry)) {
      if (sources[name] === "custom" && !opts?.fences?.[name]) registry[name] = holdStep(registry[name]!);
    }
  }

  // `type@vN` references resolve through the workspace's version archive.
  if (opts?.loadVersion) withStepVersions(registry, sources, opts.loadVersion, opts.sandboxed);

  return { registry, sources, ...(unanswered ? { unanswered } : {}) };
}

/**
 * Discover and dynamically import all step files in `baseDir`, adding them
 * to `registry` and recording the load tier in `sources`. Names that
 * collide with already-registered steps are skipped with a warning so a
 * lower-priority tier can never shadow a higher one.
 */
async function loadStepsFrom(
  baseDir: string,
  registry: StepRegistry,
  sources: StepSources,
  tier: "lib" | "custom",
): Promise<void> {
  const files = await findStepFiles(baseDir);
  for (const file of files) {
    const name = stepNameFromPath(file, baseDir);
    if (name in registry) {
      console.warn(`Warning: ${tier} step "${name}" conflicts with existing step, skipping`);
      continue;
    }
    if (tier === "custom") await warnPastServices(file, name);
    const def = await loadStepFile(file);
    if (def) {
      registry[name] = def;
      sources[name] = tier;
    }
  }
}

/**
 * The custom tier in container mode: every step file a stand-in from its
 * definition (`sandboxed.define`, all the files at once), save the ones in
 * `inProcess` (a package's, behind its fence), imported here as before.
 * Returns why each that didn't load didn't, and whether one of them got no
 * answer from its sandbox.
 */
async function loadSandboxed(
  baseDir: string,
  registry: StepRegistry,
  sources: StepSources,
  sandboxed: SandboxedSteps,
  inProcess: ReadonlySet<string>,
): Promise<{ errors: Record<string, string>; unanswered: boolean }> {
  const errors: Record<string, string> = {};
  let unanswered = false;
  const found: Array<{ name: string; file: string; url: string }> = [];
  for (const file of await findStepFiles(baseDir)) {
    const name = stepNameFromPath(file, baseDir);
    if (name in registry) {
      console.warn(`Warning: custom step "${name}" conflicts with existing step, skipping`);
      continue;
    }
    await warnPastServices(file, name);
    if (inProcess.has(name)) {
      const def = await loadStepFile(file);
      if (def) {
        registry[name] = def;
        sources[name] = "custom";
      }
      continue;
    }
    found.push({ name, file, url: await hashedUrl(pathToFileURL(file)) });
  }
  const defs = found.length ? await sandboxed.define(found.map((f) => f.url)) : new Map();
  for (const { name, file, url } of found) {
    const got = defs.get(url);
    if (!got || "error" in got) {
      errors[name] = got?.error ?? "no definition came back";
      if (!got || got.unanswered) unanswered = true;
      console.warn(`Warning: failed to load step from ${file}: ${errors[name]}`);
      continue;
    }
    registry[name] = sandboxed.standIn(got, url);
    sources[name] = "custom";
  }
  return { errors, unanswered };
}

/**
 * Get the core-only registry (no workspace steps). Useful for testing.
 */
/** Which of `registry`'s steps are strut's own, core or lib, by name: what a
 *  strut handed its registry (a journey copy's, src/throwaway.ts) knows of
 *  them, so a package granting one of strut's steps (`job.tools`) installs
 *  there as on a server (src/job-seed.ts `strutGrantProblem`). */
export async function strutSources(registry: StepRegistry): Promise<StepSources> {
  const { sources } = await buildRegistry();
  return Object.fromEntries(Object.entries(sources).filter(([type, source]) => (source === "core" || source === "lib") && registry[type]));
}

export function coreRegistry(): StepRegistry {
  return { ...CORE_STEPS };
}

/**
 * Build a registry from in-code step definitions, layered on top of the
 * engine-shipped **core** and **lib** steps. For consumers using strut
 * as a library who prefer registering steps in code rather than via
 * filesystem discovery.
 *
 * The resulting registry contains:
 *   - **core/** — the built-in steps (http, exec, log, if, loop,
 *     foreach, subflow, llm, agent, image, wait, pack)
 *   - **lib/** — engine-shipped domain integrations (e.g.
 *     `github/fetch-pr`). Their step *files* are imported here (cheap:
 *     just schema + metadata); their heavy SDK deps are `await import()`-ed
 *     inside `run()`, so they only load when a step actually executes.
 *     See AGENTS.md "Lib step dependency convention".
 *   - whatever you pass in `steps`
 *
 * Workspace **custom/** steps are loaded via `buildRegistry(customDir)`
 * instead — they're never included here.
 *
 * Each step is keyed by its `type` field. Duplicates among `steps`
 * throw. A user step whose `type` collides with a core or lib step
 * shadows it (with a warning), so callers can deliberately override
 * e.g. the built-in `http` step.
 *
 * ```ts
 * const registry = await createRegistry([myStep, anotherStep]);
 * await runWorkflow(flow, input, registry, { services });
 * ```
 */
export async function createRegistry(
  steps: AnyStepDef[],
): Promise<StepRegistry> {
  const registry: StepRegistry = { ...CORE_STEPS };

  // Load lib/ steps (dynamic imports).
  const sources: StepSources = {};
  for (const name of Object.keys(CORE_STEPS)) sources[name] = "core";
  await loadStepsFrom(LIB_DIR, registry, sources, "lib");

  // Layer user-supplied steps on top (shadowing allowed, with warnings).
  const seen = new Set<string>();
  for (const def of steps) {
    if (!def || typeof def !== "object" || !def.type || !def.run) {
      throw new Error(
        `createRegistry: invalid step definition (missing "type" or "run")`,
      );
    }
    if (seen.has(def.type)) {
      throw new Error(`createRegistry: duplicate step type "${def.type}"`);
    }
    seen.add(def.type);
    if (def.type in registry) {
      const tier = def.type in CORE_STEPS ? "core" : "lib";
      console.warn(
        `[strut] createRegistry: user step "${def.type}" shadows built-in ${tier} step`,
      );
    }
    registry[def.type] = def;
  }
  return registry;
}
