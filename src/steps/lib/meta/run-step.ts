import { z } from "zod";
import { defineStep, workflowOf, type AnyStepDef, type StepContext } from "../../../core.js";
import { ORCHESTRATOR_WORKFLOW } from "../../../orchestrator-seed.js";
import { nameInPackage, nameInsidePackage } from "../../../package-lookup.js";
import { proposeCall } from "../../../proposals.js";
import { baseType } from "../../../step-ref.js";
import { requireAuthoring } from "./_shared.js";

/** Why `type` may not run here: the agent calling this tool asks a person
 *  before running it (`ctx.gated`, its `approve`), so it is that tool's to
 *  propose. Compared on the bare type (a pin is the same step), named from
 *  the agent's package as its tools are. Null when nothing gates it. */
function gatedRefusal(type: string, ctx: Pick<StepContext, "gated" | "package">): string | null {
  if (!ctx.gated?.size) return null;
  const gated = new Set([...ctx.gated].map(baseType));
  const named = nameInPackage(ctx.package, baseType(type), (t) => gated.has(t));
  if (!gated.has(named)) return null;
  const tool = nameInsidePackage(ctx.package, named).replace(/[^a-zA-Z0-9_]/g, "_");
  return `Nothing was run — "${type}" asks the person before it runs here, so meta/run-step does not run it. Call it as your tool ${tool}: that proposes the call, and it runs when they accept.`;
}

/** Whether the agent calling this tool asks a person before running `type`
 *  though it is none of its tools (`ctx.asks`): proposed here, as its tool
 *  would be. Compared as `gatedRefusal` compares. */
function asked(type: string, ctx: Pick<StepContext, "asks" | "package">): boolean {
  if (!ctx.asks?.size) return false;
  const asks = new Set([...ctx.asks].map(baseType));
  return asks.has(nameInPackage(ctx.package, baseType(type), (t) => asks.has(t)));
}

/** The step as this run's registry holds it, by its bare type, named from
 *  the agent's package as its tools are. A step published since the run
 *  began is not in it: that one runs as before. */
function defOf(type: string, ctx: Pick<StepContext, "registry" | "package">): { type: string; def: AnyStepDef } | undefined {
  const registry = ctx.registry;
  if (!registry) return undefined;
  const named = nameInPackage(ctx.package, baseType(type), (t) => !!registry[t]);
  const def = registry[named];
  return def ? { type: named, def } : undefined;
}

/** What the model reads beside a proposal made here, as a gated tool's
 *  description says of its own (`GATE_NOTE`). */
const PROPOSED_NOTE =
  "PROPOSED, not run: a person accepts or rejects this on a card, and nothing changes until they accept. Say in your reply what you proposed and why; do not propose the same change again, and do not wait for the decision — it reaches you on a later turn.";

/**
 * A step that says who accepts it (`StepDef.approver`: an admin's decision,
 * as `package/install`, or a package's own write) is a PERSON's to allow
 * wherever it is called from, so by name it is proposed, exactly as a tool
 * in an agent's `approve` is (`proposeCall`): a card for the person who
 * decides, `admin_required:` in a turn whose person is known not to be an
 * admin, held in a trial. Without this a step that declares `approver` but
 * is in no `approve` list would run here with no card
 * (plans/admin-asks-assistant.md §2). So is a step the calling agent's
 * `approve` names that is none of its tools (`ctx.asks`): left out of the
 * tools, it waits for the person all the same.
 */
async function propose(type: string, def: AnyStepDef, cfg: { config?: Record<string, unknown>; rationale?: string }, ctx: StepContext): Promise<unknown> {
  const parsed = def.input.safeParse(cfg.config ?? {});
  if (!parsed.success) return { error: `Nothing was proposed — invalid config for "${type}": ${parsed.error.message}` };
  try {
    // A call the step answers itself has nothing for a person to decide here.
    const own = def.answerGated ? await def.answerGated(parsed.data, ctx) : undefined;
    if (own !== undefined) return own;
    const rationale = cfg.rationale?.trim() || undefined;
    // The agent's session, so its thread is told the decision.
    const asked = await proposeCall(type, def, parsed.data, rationale, ctx, ctx.agentTurn ? { session: ctx.agentTurn.session } : {});
    return { ...asked, note: PROPOSED_NOTE };
  } catch (err) {
    return { error: `Nothing was proposed — ${(err as Error).message}` };
  }
}

export default defineStep({
  type: "meta/run-step",
  description:
    "Run one step alone with a config and input, and return its output and events: for testing a step while you author it. A step one of your tools proposes is refused: call that tool. A step a person must allow is proposed, not run, and nothing changes until they accept. In a conversation's own turn it runs only steps that read; any other is a job's.",
  input: z.object({
    type: z.string().describe("Step type, e.g. 'http'"),
    config: z
      .record(z.string(), z.any())
      .optional()
      .describe("The step's config, as in a workflow; {{ input.* }} and {{ params.* }} resolve"),
    input: z.any().optional().describe("Input, for {{ input.* }}"),
    params: z.record(z.string(), z.any()).optional().describe("Params, for {{ params.* }}"),
    rationale: z.string().optional().describe("For a proposed step: why, in a sentence or two for the person"),
    cassette: z
      .enum(["record", "replay"])
      .optional()
      .describe("record: run live and save its external calls to a fixture. replay: answer them from the fixture, offline."),
    cassetteName: z
      .string()
      .optional()
      .describe("Fixture name (default: the step type)"),
    keep: z.boolean().optional().describe("Keep the run, under the name `step:<type>`"),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const refused = gatedRefusal(cfg.type, ctx);
    if (refused) return { error: refused };
    const known = defOf(cfg.type, ctx);
    if (known && (known.def.approver !== undefined || asked(known.type, ctx))) return propose(known.type, known.def, cfg, ctx);
    // The assistant's own turn (the conversation workflow) answers from what
    // this server already holds and never waits on work: by name it READS
    // (a step whose `effect` is `read`) and proposes (above). Anything else
    // is a job's, as the turn's rules say (src/concepts/Orchestrator.md).
    const turn = workflowOf(ctx) === ORCHESTRATOR_WORKFLOW;
    if (turn && known?.def.effect !== "read") {
      return {
        error: known
          ? `Nothing was run — "${cfg.type}" does more than read, and in a conversation's turn meta/run-step runs only a step that reads. Running it is a job's: start one.`
          : `Nothing was run — no step "${cfg.type}" here. meta/search-steps finds a step by what it does, meta/get-step reads its config.`,
      };
    }
    const result = await requireAuthoring(ctx.services).runStep(cfg.type, {
      config: cfg.config,
      input: cfg.input,
      params: cfg.params,
      // A turn's read is a plain live run: no fixture, nothing kept.
      ...(turn ? {} : { cassette: cfg.cassette, cassetteName: cfg.cassetteName, keep: cfg.keep }),
      // As this run's own tool call would: under this run, as its person,
      // on its job, so a proposal the step makes shows where theirs do.
      parentRunId: ctx.runId,
      ...(ctx.job ? { job: ctx.job } : {}),
      ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
      ...(ctx.actor ? { actor: ctx.actor } : {}),
      ...(ctx.principal ? { principal: ctx.principal } : {}),
      // A run on a Concept branch runs the step on it (src/branches.ts).
      ...(ctx.branch ? { branch: ctx.branch } : {}),
      // A trial's step run is a trial (src/trials.ts).
      ...(ctx.trial ? { trial: ctx.trial } : {}),
    });
    // The turn reads the answer alone: a read's events say nothing the
    // person asked for, and they would sit in the conversation for good.
    if (!turn || !("runId" in result)) return result;
    const r = result as { status: string; output?: unknown; error?: { message: string } };
    return r.status === "success" ? { status: r.status, output: r.output } : { status: r.status, error: r.error?.message ?? "the step failed" };
  },
});
