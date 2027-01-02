/**
 * The `run/*` steps are thin over the runs capability (`src/runs.ts`) that
 * `createStrut` builds into `ctx.services.runs` — the same layers the run
 * routes call. Unsealed: an agent takes them as `agentTools: ["run/*"]`, an
 * APP reaches them through `step_run` on its `grants.workflows`
 * (plans/apps.md §5). A SEALED workflow (a grading harness, `sealed: true`)
 * is refused by name inside the capability, as the meta/* twins refuse it:
 * these are a model's door, and what a harness was handed must stay out
 * of its reach (EVOLVE_SPEC §6).
 */
import { z } from "zod";

import type { RunCaller } from "../../../runs.js";

export { requireRuns, type RunsCapability } from "../../../runs.js";

/** Who asks (`RunCaller`): the step's actor and, for a page's call, its app
 *  — what opens a sealed workflow a person granted that app — and, for a
 *  host's call, the host (a paired device reaches only its own runs); and
 *  the Concept branch it asks from. */
export function callerOf(ctx: { actor?: string; app?: RunCaller["app"]; host?: { name: string }; branch?: string }): RunCaller {
  return { ...(ctx.actor ? { actor: ctx.actor } : {}), ...(ctx.app ? { app: ctx.app } : {}), ...(ctx.host ? { host: ctx.host.name } : {}), ...(ctx.branch ? { branch: ctx.branch } : {}) };
}

/** A step's `workflow` as its frame means it: inside a package, the
 *  package's own workflow first (src/package-lookup.ts) — so an app in a
 *  package, or a workflow in one, names its siblings bare. */
export async function inFrame<T extends { workflow?: string }>(cfg: T, ctx: { resolveWorkflow?: (name: string) => Promise<string> }): Promise<T> {
  if (!cfg.workflow || !ctx.resolveWorkflow) return cfg;
  return { ...cfg, workflow: await ctx.resolveWorkflow(cfg.workflow) };
}

/**
 * A run's input as a tool takes it: a JSON object, so the model is told to
 * send one. Models often send an object field as its JSON text instead;
 * that text is parsed back to the object, so what runs (and what a
 * proposal of the call records, and a card shows) is the object.
 */
export function runInput(description: string) {
  const parsed = (value: unknown) => {
    if (typeof value !== "string") return value;
    try {
      const object: unknown = JSON.parse(value);
      return object && typeof object === "object" && !Array.isArray(object) ? object : value;
    } catch {
      return value;
    }
  };
  return z.preprocess(parsed, z.record(z.string(), z.any())).optional().describe(description);
}
