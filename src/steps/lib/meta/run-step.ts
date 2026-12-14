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
 * (plans/admin-asks-assistant.md §2).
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
    "Run a SINGLE step in isolation with a given config + input and return its output + events — the inner loop for authoring: meta/create-step → meta/run-step → meta/edit-step → meta/run-step until the output is right. A sealed step (a grader) is refused, and so is a step one of your tools PROPOSES rather than runs: call that tool instead. " +
    "A step only a person may allow (an admin's: it changes this server for everyone) is PROPOSED, not run: the answer is { proposal, status: \"pending\", title, note }, a card the person accepts, and nothing changes until they do. " +
    "In a conversation's own turn it runs only a step that READS (and proposes as above), answering { status, output } or { status, error }: any other step is a job's. " +
    "Set cassette:'record' to run live AND capture the step's external service calls to a reusable fixture (secrets scrubbed); then cassette:'replay' to iterate OFFLINE against it — deterministic, no rate limits, no cost, no side effects. Sees steps published earlier in this same run (the registry is re-read fresh). Returns { runId, status, output?, error?, events, recorded?, kept? } — `kept` is the run-store key when the run was persisted.",
  input: z.object({
    type: z.string().describe("Step type to run, e.g. 'candidates/my-fetcher' or 'http'."),
    config: z
      .record(z.string(), z.any())
      .optional()
      .describe("The step's config (same shape as in a workflow). Templates like {{ input.* }} / {{ params.* }} are resolved."),
    input: z.any().optional().describe("Workflow input object, referenced in config via {{ input.* }}."),
    params: z.record(z.string(), z.any()).optional().describe("Params knobs, referenced via {{ params.* }}."),
    rationale: z.string().optional().describe("Only for a step that is PROPOSED: one or two sentences for the person, why this change, in their terms."),
    cassette: z
      .enum(["record", "replay"])
      .optional()
      .describe("record: run live + capture external calls to a fixture. replay: serve them from the fixture (offline). Omit for a plain live run."),
    cassetteName: z
      .string()
      .optional()
      .describe("Fixture name (defaults to the step type). Use distinct names to keep multiple scenarios per step."),
    keep: z.boolean().optional().describe('Persist this run under the run-store key `step:<type>` (read it back with list_runs / get_run on that key). Runs of a step that has claims are kept automatically — they can become evidence; set this to keep a run of a step that has none.'),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const refused = gatedRefusal(cfg.type, ctx);
    if (refused) return { error: refused };
    const known = defOf(cfg.type, ctx);
    if (known?.def.approver !== undefined) return propose(known.type, known.def, cfg, ctx);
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
