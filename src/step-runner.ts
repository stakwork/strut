/**
 * Custom steps in the run's sandbox (plans/agent-containers.md §5). In
 * container mode a custom step's code never runs in strut's process: the
 * registry holds a STAND-IN built from the step's definition, read in a
 * sandbox, and the stand-in's `run` sends the config to a RUNNER in the
 * run's own sandbox, which imports the step and runs it there.
 *
 * - **The runner** is one `node` per sandbox, started on the run's first
 *   custom step and kept while the run lasts (it ends with the sandbox).
 *   strut hands it its own code (`RUNNER`, `node -e`), so it always speaks
 *   this strut's protocol whatever image the sandbox runs. From strut's image
 *   it takes tsx, to import a `.ts` step, zod and strut's `src/yaml.ts`. A
 *   step's `import "strut"` is a module with `z`, `defineStep`, `dumpYaml`
 *   and `loadYaml` alone (what custom steps import; a type is erased).
 * - **The protocol:** JSON lines over its stdin and stdout, both ways, bytes
 *   as `{ $bytes: <base64> }`. strut asks `inspect` (a file's definition as
 *   data) or `call` (one of its functions on a config and the data of the
 *   context); the runner answers each by its id, and meanwhile asks strut
 *   for a service (`service`) or sends an event (`emit`).
 * - **`ctx.services` goes home.** In the runner `ctx.services` is a proxy:
 *   a call is a message to strut, which makes it on the run's own services,
 *   as the run's person, so a cassette still records it and masking still
 *   applies. Only the calls in `CROSSING`; any other answers with an error
 *   that names it. A run's files are its own run's alone.
 * - **Inspect once.** A step's definition (`StepDefinition`: its data, its
 *   schemas as JSON Schema, which of its functions it has) is read in a
 *   throwaway sandbox when the registry first meets a file, and kept by the
 *   file's hash (that of the file and every file it imports by a relative
 *   path) under `<dataDir>/steps/_definitions/`.
 *
 * docs/engine.md "Custom steps in the sandbox".
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { AnyStepDef, StepContext } from "./core.js";
import type { Program, SandboxFor, StartProgram } from "./shell.js";

/** Where strut lives in its own image (its WORKDIR): tsx and zod for the runner. */
export const IMAGE_STRUT_ROOT = "/usr/src/strut";

/** What a step's file says of itself, as data: what the registry's stand-in
 *  is built from. */
export interface StepDefinition {
  type: string;
  /** JSON Schema of the config as written (`io: "input"`) and of the output. */
  input: Record<string, unknown>;
  output: Record<string, unknown>;
  /** Which of its optional functions it has. */
  fns: Array<"describe" | "answerGated" | "onReplay">;
  description?: string;
  graphNotes?: AnyStepDef["graphNotes"];
  secrets?: string[];
  effect?: AnyStepDef["effect"];
  redact?: string[];
  sealed?: boolean;
  approver?: "admin";
  worker?: boolean;
  /** `after.step`; its `when`, a function, doesn't cross (`standIn`). */
  after?: { step: string };
}

/** The services a custom step reaches from its sandbox, by name. Adding one
 *  is adding its name. Not the whole bag: it holds calls that cross people
 *  (`secrets.forPrincipal`) and live objects (a graph transaction). */
const GRAPH_READS = ["getNode", "getNodeByKey", "namesLike", "neighbors", "search", "getSchema", "listSchemas", "listNamespaces", "connectionCounts", "incoming", "outgoing", "edgesAmong"];
export const CROSSING: readonly string[] = [
  "http",
  "secrets.get",
  "shell",
  "artifacts.dir",
  "artifacts.read",
  "artifacts.write",
  "artifacts.list",
  ...GRAPH_READS.map((r) => `graph.reader.${r}`),
];

/**
 * The runner, as the code strut hands `node -e`. Plain JavaScript, with no
 * template literal of its own. argv: strut's root in the image.
 */
export const RUNNER = String.raw`
import { register } from "node:module";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const root = process.argv[1];
// stdout is the protocol's: a step's own output goes to stderr.
const out = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
console.log = console.info = console.debug = console.error;
process.on("unhandledRejection", (e) => console.error("[step-runner] unhandled rejection:", e));
process.on("uncaughtException", (e) => console.error("[step-runner] uncaught exception:", e));

// "strut" (and "vein", its old name) is z, defineStep and the yaml pair
// alone; zod and js-yaml from strut's own.
const small =
  'export { z } from "zod"; export function defineStep(def) { return def; } ' +
  "export { dumpYaml, loadYaml } from " + JSON.stringify(pathToFileURL(root + "/src/yaml.ts").href) + ";";
const strut = "data:text/javascript," + encodeURIComponent(small);
const hook =
  "const strut = " + JSON.stringify(strut) + "; const base = " + JSON.stringify(pathToFileURL(root + "/package.json").href) + ";" +
  "export async function resolve(s, c, next) {" +
  "  if (s === 'strut' || s === 'vein') return { url: strut, shortCircuit: true };" +
  "  if (c.parentURL === strut) return next(s, { ...c, parentURL: base });" +
  "  return next(s, c);" +
  "}";
register("data:text/javascript," + encodeURIComponent(hook));

const enc = (v) => JSON.stringify(v, function (k, x) {
  const raw = this[k];
  return raw instanceof Uint8Array ? { $bytes: Buffer.from(raw).toString("base64") } : x;
});
const dec = (s) => JSON.parse(s, (k, x) => (x && typeof x === "object" && typeof x.$bytes === "string" && Object.keys(x).length === 1 ? Buffer.from(x.$bytes, "base64") : x));
const send = (m) => out(enc(m) + "\n");
const fault = (e) => ({ message: e instanceof Error ? e.message : String(e), ...(e && typeof e.name === "string" ? { name: e.name } : {}), ...(e && typeof e.code === "string" ? { code: e.code } : {}) });

const loaded = new Map();
const load = (url) => {
  let p = loaded.get(url);
  if (!p) {
    p = import(url).then((m) => {
      const d = m.default ?? m;
      if (!d || typeof d !== "object" || !("type" in d) || !("run" in d)) throw new Error("no valid default export: expected export default defineStep({ type, input, output, run })");
      return d;
    });
    loaded.set(url, p);
    p.catch(() => loaded.delete(url));
  }
  return p;
};

const DATA = ["description", "graphNotes", "secrets", "effect", "redact", "sealed", "approver", "worker"];
const FNS = ["describe", "answerGated", "onReplay"];
async function inspect(url) {
  const d = await load(url);
  const { z } = await import("strut");
  const schema = (s, io) => z.toJSONSchema(s, { io, unrepresentable: "any" });
  const def = { type: String(d.type), input: schema(d.input, "input"), output: schema(d.output, "output"), fns: FNS.filter((f) => typeof d[f] === "function") };
  for (const k of DATA) if (d[k] !== undefined) def[k] = d[k];
  if (d.after && typeof d.after.step === "string") def.after = { step: d.after.step };
  return def;
}

// ctx.services: a call is a message to strut, answered by its number.
let asked = 0;
const waiting = new Map();
const service = (id, name, args) => new Promise((resolve, reject) => {
  const n = ++asked;
  waiting.set(n, { resolve, reject });
  send({ id, service: n, name, args });
});
const services = (id, path) => new Proxy(() => {}, {
  get(_t, k) {
    if (typeof k !== "string" || k === "then") return undefined;
    return services(id, path ? path + "." + k : k);
  },
  apply(_t, _self, args) {
    return service(id, path, args);
  },
});

async function call(m) {
  const d = await load(m.url);
  const fn = d[m.fn];
  if (typeof fn !== "function") throw new Error(String(d.type) + " has no " + m.fn);
  // strut's copy of the schema is for listings and an early error; the real one decides.
  const cfg = d.input.parse(m.cfg);
  const ctx = { ...m.ctx, services: services(m.id, ""), emit: async (event) => void send({ id: m.id, emit: event }) };
  return m.fn === "onReplay" ? fn(cfg, ctx, m.output) : fn(cfg, ctx);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try {
    m = dec(line);
  } catch {
    return;
  }
  if (m.reply !== undefined) {
    const w = waiting.get(m.reply);
    if (!w) return;
    waiting.delete(m.reply);
    if (m.error) w.reject(Object.assign(new Error(m.error.message), m.error));
    else w.resolve(m.value);
    return;
  }
  (m.op === "inspect" ? inspect(m.url) : call(m)).then(
    (value) => send({ id: m.id, value }),
    (e) => send({ id: m.id, error: fault(e) }),
  );
});
`;

// ── strut's side ───────────────────────────────────────────────────────────

const encode = (v: unknown) =>
  JSON.stringify(v, function (this: Record<string, unknown>, k, x) {
    const raw = this[k];
    return raw instanceof Uint8Array ? { $bytes: Buffer.from(raw).toString("base64") } : x;
  });
const decode = (s: string) =>
  JSON.parse(s, (_k, x) => (x && typeof x === "object" && typeof x.$bytes === "string" && Object.keys(x).length === 1 ? Buffer.from(x.$bytes, "base64") : x));

/** What a runner's call is told of its context: data alone. */
function contextData(ctx: StepContext): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ["runId", "path", "workflow", "package", "input", "job", "budgetJob", "actor", "principal", "branch", "attachments", "settings"] as const) {
    if (ctx[k] !== undefined) out[k] = ctx[k];
  }
  return out;
}

/** A service call from the runner, made on the run's own services: one of
 *  `CROSSING`, and a run's files only its own run's. */
async function cross(ctx: StepContext, name: string, args: unknown[]): Promise<unknown> {
  if (!CROSSING.includes(name)) {
    throw new Error(`ctx.services.${name} is not one a custom step reaches from its sandbox. It reaches: ${CROSSING.filter((c) => !c.startsWith("graph.reader.")).join(", ")}, and graph.reader's reads`);
  }
  if (name.startsWith("artifacts.") && args[0] !== ctx.runId) throw new Error(`ctx.services.${name}: a custom step reaches its own run's files alone (${ctx.runId})`);
  const path = name.split(".");
  let self: any = ctx.services;
  for (const p of path.slice(0, -1)) self = self?.[p];
  const fn = self?.[path.at(-1)!];
  if (typeof fn !== "function") throw new Error(`ctx.services.${name} is not on this run's services`);
  return fn.apply(self, args);
}

export interface StepRunner {
  /** A file's definition, imported at `url` (its file URL with its hash). */
  inspect(url: string): Promise<StepDefinition>;
  /** One of its functions on `cfg` with `ctx`'s data; `ctx`'s services and
   *  `emit` answer the runner's calls while it runs. */
  call(url: string, fn: "run" | StepDefinition["fns"][number], cfg: unknown, ctx: StepContext, output?: unknown): Promise<unknown>;
  /** Settles when the runner has ended. */
  exited: Promise<unknown>;
}

/** Starts a runner with `start` (the run's sandbox), in `cwd`. `root`:
 *  strut's root where the runner runs, for tsx and zod. */
export function startRunner(start: StartProgram, cwd: string, root = IMAGE_STRUT_ROOT): StepRunner {
  const program: Program = start({
    cmd: "node",
    args: ["--import", pathToFileURL(`${root}/node_modules/tsx/dist/loader.mjs`).href, "--input-type=module", "-e", RUNNER, root],
    cwd,
    stdin: true,
  });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; ctx?: StepContext }>();
  let next = 0;
  let stderr = "";
  let ended: Error | undefined;
  program.stderr.on("data", (d) => (stderr = (stderr + String(d)).slice(-4000)));
  const send = (m: unknown) => {
    if (program.stdin?.writable) program.stdin.write(`${encode(m)}\n`);
  };
  const failAll = (e: Error) => {
    ended = e;
    for (const p of pending.values()) p.reject(e);
    pending.clear();
  };
  const tail = () => {
    const t = stderr.trim().split("\n").slice(-5).join("\n");
    return t ? `: ${t}` : "";
  };
  const exited = program.exit.then(
    ({ code, signal }) => failAll(new Error(`the step runner ended (${code ?? signal})${tail()}`)),
    (e: Error) => failAll(new Error(`the step runner did not start: ${e.message}`)),
  );

  createInterface({ input: program.stdout }).on("line", (line) => {
    let m: any;
    try {
      m = decode(line);
    } catch {
      return;
    }
    const p = pending.get(m.id);
    if (!p) return;
    if (m.service !== undefined) {
      const reply = m.service;
      if (!p.ctx) return send({ reply, error: { message: "no services while a step is inspected" } });
      cross(p.ctx, String(m.name), Array.isArray(m.args) ? m.args : []).then(
        (value) => send({ reply, value }),
        (e: unknown) => send({ reply, error: { message: e instanceof Error ? e.message : String(e), ...(e instanceof Error ? { name: e.name } : {}) } }),
      );
      return;
    }
    if (m.emit !== undefined) {
      void p.ctx?.emit(m.emit).catch(() => {});
      return;
    }
    pending.delete(m.id);
    if (m.error) p.reject(Object.assign(new Error(m.error.message), m.error.code ? { code: m.error.code } : {}));
    else p.resolve(m.value);
  });

  const ask = (m: Record<string, unknown>, ctx?: StepContext) =>
    new Promise<unknown>((resolve, reject) => {
      if (ended) return reject(ended);
      const id = ++next;
      pending.set(id, { resolve, reject, ...(ctx ? { ctx } : {}) });
      send({ id, ...m });
    });

  return {
    inspect: (url) => ask({ op: "inspect", url }) as Promise<StepDefinition>,
    async call(url, fn, cfg, ctx, output) {
      const answer = ask({ op: "call", url, fn, cfg, ctx: contextData(ctx), ...(output !== undefined ? { output } : {}) }, ctx);
      // A cancel stops the wait: the run's checkpoint raises its own error.
      // The step goes on in the runner until it ends, with the sandbox.
      let watch: NodeJS.Timeout | undefined;
      const cancelled = new Promise<never>((_resolve, reject) => {
        watch = setInterval(() => {
          if (ctx.control?.state === "cancelling") ctx.control.checkpoint().catch(reject);
        }, 300);
      });
      try {
        return await Promise.race([answer, cancelled]);
      } finally {
        clearInterval(watch);
      }
    },
    exited,
  };
}

/** One runner for each run's sandbox, keyed by its start function. */
const runners = new WeakMap<StartProgram, StepRunner>();

function runnerFor(ctx: StepContext, root: string): StepRunner {
  const start = ctx.startProgram;
  const cwd = ctx.sandbox?.folders[0];
  if (!start || !cwd) throw new Error("no_sandbox: a custom step runs in its run's sandbox, and this one has none");
  let runner = runners.get(start);
  if (!runner) {
    const made = startRunner(start, cwd, root);
    runners.set(start, made);
    // One that ended (its sandbox gone, or it died) is started again on the next call.
    void made.exited.then(() => {
      if (runners.get(start) === made) runners.delete(start);
    });
    runner = made;
  }
  return runner;
}

/** The registry's stand-in for a step whose code runs in the sandbox: its
 *  definition's data, its schemas turned back into zod, and functions that
 *  ask the run's runner. `after.when` can't cross (it is synchronous), so a
 *  stand-in's waits for every pending proposal of its `after.step`. */
export function standInStep(def: StepDefinition, url: string, root = IMAGE_STRUT_ROOT): AnyStepDef {
  const callIn =
    (fn: "run" | StepDefinition["fns"][number]) =>
    async (cfg: unknown, ctx: StepContext, output?: unknown): Promise<any> =>
      runnerFor(ctx, root).call(url, fn, cfg, ctx, output);
  const data: Partial<AnyStepDef> = {};
  for (const k of ["description", "graphNotes", "secrets", "effect", "redact", "sealed", "approver", "worker"] as const) {
    if (def[k] !== undefined) (data as Record<string, unknown>)[k] = def[k];
  }
  return {
    ...data,
    type: def.type,
    input: z.fromJSONSchema(def.input as never) as unknown as AnyStepDef["input"],
    output: z.fromJSONSchema(def.output as never) as unknown as AnyStepDef["output"],
    run: callIn("run"),
    ...(def.fns.includes("describe") ? { describe: callIn("describe") } : {}),
    ...(def.fns.includes("answerGated") ? { answerGated: callIn("answerGated") } : {}),
    ...(def.fns.includes("onReplay") ? { onReplay: async (cfg: unknown, ctx: StepContext, output: unknown) => void (await callIn("onReplay")(cfg, ctx, output)) } : {}),
    ...(def.after ? { after: { step: def.after.step, when: () => true } } : {}),
  } as AnyStepDef;
}

/** Container mode's custom steps, for the registry (src/steps/registry.ts
 *  `buildRegistry`'s `sandboxed`): each file's definition and its stand-in. */
export interface SandboxedSteps {
  /** The definitions of these files, each by its hashed URL: the
   *  definition, or why it doesn't load (`unanswered`: the sandbox's own
   *  failure, which says nothing of the file). */
  define(urls: string[]): Promise<Map<string, StepDefinition | { error: string; unanswered?: true }>>;
  standIn(def: StepDefinition, url: string): AnyStepDef;
}

/** The hash a step's hashed URL carries (src/strut-resolve-hook.ts). */
const hashOf = (url: string) => new URL(url).searchParams.get("hash") ?? "";

/**
 * Definitions read in a throwaway sandbox from `sandboxFor` (no job, no
 * person), one for all the files a registry build has not met, and kept in
 * `cacheDir` by hash. An import error the runner reports is kept too, since
 * the same files give the same error; a sandbox that can't start is not.
 */
export function sandboxedSteps(o: { sandboxFor: SandboxFor; cacheDir: string; root?: string }): SandboxedSteps {
  const root = o.root ?? IMAGE_STRUT_ROOT;
  const cached = new Map<string, StepDefinition | { error: string }>();
  const fileOf = (url: string) => join(o.cacheDir, `${hashOf(url)}.json`);
  return {
    standIn: (def, url) => standInStep(def, url, root),
    async define(urls) {
      const out = new Map<string, StepDefinition | { error: string; unanswered?: true }>();
      const missing: string[] = [];
      for (const url of urls) {
        const hit = cached.get(url) ?? (await readFile(fileOf(url), "utf8").then((t) => JSON.parse(t) as StepDefinition | { error: string }, () => undefined));
        if (hit) out.set(url, hit);
        else missing.push(url);
      }
      if (!missing.length) return out;
      const run = `steps-${randomBytes(4).toString("hex")}`;
      let failure: Error | undefined;
      const box = o.sandboxFor({ run, onFailure: (e) => (failure = e) });
      try {
        const runner = startRunner(box.start, box.folders[0]!, root);
        await mkdir(o.cacheDir, { recursive: true });
        for (const url of missing) {
          let got: StepDefinition | { error: string };
          try {
            got = await runner.inspect(url);
          } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            // The sandbox, or the runner itself, is no answer about the file.
            if (failure || /^the step runner (ended|did not start)/.test(message)) {
              out.set(url, { error: failure?.message ?? message, unanswered: true });
              continue;
            }
            got = { error: message };
          }
          out.set(url, got);
          cached.set(url, got);
          await writeFile(fileOf(url), JSON.stringify(got)).catch(() => {});
        }
      } finally {
        await box.remove().catch(() => {});
        await rm(box.folders[0]!, { recursive: true, force: true }).catch(() => {});
      }
      return out;
    },
  };
}
