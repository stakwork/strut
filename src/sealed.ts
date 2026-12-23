/**
 * Sealed — what the meta surface may never touch (EVOLVE_SPEC §6). The
 * `meta/*` steps an in-workflow agent gets (`authoring.ts`) run, inspect and
 * publish workflows on behalf of a model; a grading harness's run log records
 * what its graders were handed — gold and rubric text — and a candidate that
 * embeds its grader has oracle access. So a SEALED workflow or step is
 * refused by name (publish over, edit, run, run history, verify) and a
 * publish whose closure reaches one is refused (the step by type, the
 * workflow through a `subflow`, a grader in an `agentTools` grant).
 *
 * ONE source, two shapes:
 *   - a step-namespace list: `DEFAULT_SEALED_STEPS` plus `STRUT_SEALED`
 *     (comma-separated globs, per deployment);
 *   - `sealed: true` on the thing itself — a workflow's top-level YAML key
 *     (content, so it rides in the version hash and a seeded template
 *     carries it; `Flow.sealed`) or a step def's field
 *     (`defineStep({ sealed: true })`).
 *
 * Three readers, two functions: the meta surface's gates (`authoring.ts`),
 * a check's closure when it is written (`claims-authoring.ts`, fixed point
 * 2) and when it runs (`verify.ts`). Sealing is the only line: the meta
 * surface publishes over any other workflow and edits any other step
 * (ruled 2026-11-10). Who WROTE what is provenance — a version's `source`,
 * the workflow's `publisher` stamp — and only a harness the surface never
 * wrote to records `observed` evidence.
 */
import { isFirstParty, workflowOf, type StepContext, type StepRegistry } from "./core.js";
import { globToRegExp, type FlowClosure } from "./closure.js";
import { bootEnv } from "./env.js";

/** Sealed on every deployment: the eval primitives and the meta surface
 *  itself (no authoring one hop away). A deployment's graders seal
 *  themselves on their defs, or are added here through `STRUT_SEALED` — a
 *  grader's namespace usually also holds the producer's door
 *  (`gaia/get-task` strips the gold), so a namespace is sealed whole only
 *  when all of it is. */
export const DEFAULT_SEALED_STEPS: readonly string[] = ["eval/*", "meta/*"];

/** The deployment's sealed step globs: the defaults plus `STRUT_SEALED`. */
export function sealedStepPatterns(env: Record<string, string | undefined> = bootEnv()): string[] {
  const extra = (env["STRUT_SEALED"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return [...new Set([...DEFAULT_SEALED_STEPS, ...extra])];
}

/** Is `type` sealed — by namespace, or by its own def (`sealed: true`)? */
export function isSealedStep(type: string, registry?: StepRegistry, patterns: readonly string[] = sealedStepPatterns()): boolean {
  return patterns.some((p) => globToRegExp(p).test(type)) || registry?.[type]?.sealed === true;
}

/**
 * The first sealed thing a closure reaches, as a phrase for an error, or
 * null: `workflow "gaia-run"` (through a subflow), `step "gaia/evaluate"`
 * (by type), `grant "meta/*"` (an agentTools entry, as written, or read off
 * params), `grant "*" (reaches "gaia/evaluate")` (expanded over the
 * registry), or a grant the closure cannot read before the run
 * (`"{{ input.tools }}"`), which could name anything.
 */
export function sealedInClosure(closure: FlowClosure, registry: StepRegistry, patterns: readonly string[] = sealedStepPatterns()): string | null {
  const sealed = (type: string) => isSealedStep(type, registry, patterns);
  for (const w of closure.workflows) if (w.sealed) return `workflow "${w.workflow}"`;
  const unread = closure.unreadGrants[0];
  if (unread) return `grant "${unread}" (read only when the run starts, so it may name anything)`;
  for (const t of closure.types) if (sealed(t)) return `step "${t}"`;
  for (const grant of closure.agentTools) {
    if (sealed(grant)) return `grant "${grant}"`;
    if (!grant.includes("*")) continue;
    const re = globToRegExp(grant);
    const reached = Object.keys(registry).find((t) => re.test(t) && sealed(t));
    if (reached) return `grant "${grant}" (reaches "${reached}")`;
  }
  return null;
}

/** A page's own call: the single-step run (src/run-step.ts `RUN_STEP_FLOW`,
 *  `pageCall`), kept here as text as graph/scope.ts keeps `PAGE_CALL`. */
const PAGE_CALL = "__run_step__";

type CallerCtx = Partial<Pick<StepContext, "app" | "nested" | "path" | "workflow" | "trial" | "agentTool" | "frame">>;

/** Strut's own page shown to an admin of this server, making its own call
 *  (src/run-step.ts `pageCall`): never a run it launched, never an app's. */
export function isAdminPage(ctx: CallerCtx | undefined): boolean {
  const app = ctx?.app;
  return !!app && isFirstParty(app) && app.admin === true && !ctx!.nested && workflowOf(ctx!) === PAGE_CALL;
}

/**
 * May this caller write and read SEALED claims (the `sealed` namespace,
 * src/graph/claims.ts)? The sealed rule above, applied to claims: a grading
 * harness's own steps — a workflow `sealed: true`, which the meta surface
 * can never publish — and strut's own page shown to an admin. Never a
 * trial's run (the solver), never an agent's tool call (the optimizer, or
 * any model), never anything else. Who calls decides it: no parameter
 * widens it, and a budget has nothing to do with it.
 */
export function sealedCaller(ctx: CallerCtx | undefined): boolean {
  return !!ctx && !ctx.trial && !ctx.agentTool && (isAdminPage(ctx) || ctx.frame?.sealed === true);
}
