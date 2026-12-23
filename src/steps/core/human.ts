/**
 * `human` — a person as a step of a workflow.
 *
 * Who the people are, how a task reaches one and what an answer earns is a
 * PACKAGE's (src/human-provider.ts): the one on this server whose
 * `strut.yaml` names `provides.human`. This step hands it the ask each time
 * it runs (when the run first reaches it, and again each time the run
 * wakes), and the package answers one of:
 *
 * 1. open: the run PARKS on `human:<package>:<id>` (src/park.ts) and leaves
 *    memory as `waiting`, until that package wakes it;
 * 2. settled: the step's output, `{ answer, by, task }` and what the package
 *    adds (`pay`, `answers`, `attachments`);
 * 3. none: it holds no kind of work of that name, and the step fails
 *    `unknown_type:`.
 *
 * A throw of the package's fails the step with that message, so `onError`
 * applies (`task_expired:`, `task_cancelled:`, `task_disputed:`).
 *
 * Refused before anything is asked where the run could never be woken (a
 * single-step run, an agent's tool call: `ctx.parkRefusal`), on a server
 * where no package answers, and in a run that may not ask a person: a run
 * anyone may start (a public run), a run another strut launched with no
 * person's credential, and the runs either started.
 *
 * PAY: a settled answer's `pay: { msat, usd? }` marks the output with those
 * dollars as the step's cost (`withUsage`, no model call), as `remote/call`
 * marks what a seller charged: the run's totals count its human work beside
 * its model calls. Never against `maxRunCostUsd` or the Mothership, which
 * brake model calls at the gateway and never see pay. What is owed is the
 * ledger's `pay` row, written by the package through its pay door, never
 * this.
 */
import { z } from "zod";
import { defineStep, withUsage, workflowOf, type StepContext } from "../../core.js";
import { emptyUsage } from "../../pricing.js";
import type { StrutCapabilities } from "../../capabilities.js";
import { askProvider, humanTarget, COPIES_MAX, FILES_MAX, HUMAN_PARK_PREFIX, WITHIN_HOURS_MAX } from "../../human-provider.js";

const ATTACHMENT = z.object({ name: z.string(), mediaType: z.string(), size: z.number(), path: z.string() });

const EXAMPLE = `- id: review
  type: human
  config:
    task: pet-match          # the task type: an admin made it
    show:                    # what the worker's app is handed
      lost: "{{ input.lost }}"
      found: "{{ input.found }}"
      guess: "{{ match.object }}"
    files: ["found.jpg", "lost/*.jpg"]   # what the worker may open
    withinHours: 48
    # copies: 2              # ask two workers; the type's copies rule decides
  options:
    onError:                 # nobody answered in time: keep the model's guess
      id: guess
      type: pack
      config:
        answer: "{{ match.object }}"
        by: model`;

export default defineStep({
  type: "human",
  description: `Ask a PERSON: make a task of a task type and wait — the run leaves memory — until a worker answers it in the type's app; the answer is this step's output, \`{ answer, by, task }\` (\`by\`: the worker), with \`pay: { msat, usd }\` when the type pays — counted in the run's cost. \`copies: N\` asks N workers (up to the type's \`copies.max\`; a type without a copies rule asks one): the answer is the one enough of them agreed on, \`by\` the first who gave it, and \`answers\` every copy as \`[{ answer, by, agrees }]\`; answers that never agree fail the step \`task_disputed:\` and \`onError\` runs. A type that takes files (its \`attachments\` rule: a photo of a document) has the worker send them with the answer: saved in this run's artifacts, named by the output's \`attachments\` (\`[{ name, mediaType, size, path }]\`), which a later agent puts on its prompt with \`attachments: "{{ <this step's id>.attachments }}"\`. The task type (an admin's: its app, the answer's shape, its pay) must exist and be enabled. \`files\` are paths under the run's files (the job's directory on a job run, else the run's artifacts); \`*\` and \`?\` match within one folder, expanded when the task is made. Unanswered within \`withinHours\` (the type's default otherwise), the step fails \`task_expired:\` and \`onError\` runs. Not in a single-step run, as an agent's tool, or in a run anyone may start (a public run). On a server where no package answers the human step, it fails.\n\n${EXAMPLE}`,
  input: z.object({
    task: z.string().min(1).describe("the task type's name (an admin makes it, with its app and the answer's shape)"),
    show: z.unknown().optional().describe("what the worker's app is handed: any JSON, at most 256 KB; name files instead of inlining them"),
    files: z
      .array(z.string().min(1))
      .max(FILES_MAX)
      .optional()
      .describe(`what the worker may open: paths under the run's files (the job's directory on a job run, else the run's artifacts); \`*\` and \`?\` match within one folder, expanded when the task is made; at most ${FILES_MAX} files`),
    withinHours: z
      .number()
      .positive()
      .max(WITHIN_HOURS_MAX)
      .optional()
      .describe("how long the task may stay unanswered, in hours (fractions allowed); the task type's default otherwise"),
    copies: z
      .number()
      .int()
      .min(1)
      .max(COPIES_MAX)
      .optional()
      .describe("how many workers answer (1 by default), at most the task type's copies.max: the task settles when enough of their answers agree, by the type's rule"),
  }),
  output: z.object({
    answer: z.unknown(),
    by: z.string(),
    task: z.string(),
    pay: z.object({ msat: z.number(), usd: z.number().optional() }).optional(),
    answers: z.array(z.object({ answer: z.unknown(), by: z.string(), agrees: z.boolean(), attachments: z.array(ATTACHMENT).optional() })).optional(),
    attachments: z.array(ATTACHMENT).optional(),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    // Nothing is made where nothing could wake the run.
    if (!ctx?.park) throw new Error("park_refused: the human step waits for a person, so it runs only as a step of a workflow run");
    if (ctx.agentTool) throw new Error("park_refused: an agent cannot wait in the middle of a turn — run the human step as a step of the workflow");
    const job = ctx.job;

    const asks = ctx.services?.humanAsks;
    const provider = asks?.provider();
    if (!provider) throw new Error("no_provider: no package answers the human step on this server — install one that does (its strut.yaml names provides.human)");
    const may = asks!.refusal(ctx.control);
    if (may) throw new Error(`park_refused: ${may}`);
    const refused = ctx.parkRefusal?.(HUMAN_PARK_PREFIX);
    if (refused) throw new Error(`park_refused: ${refused}`);
    const answer = await askProvider(ctx, provider, {
      task: cfg.task,
      workflow: workflowOf(ctx),
      runId: ctx.runId,
      path: ctx.path,
      ...(cfg.show === undefined ? {} : { show: cfg.show }),
      ...(cfg.files?.length ? { files: cfg.files } : {}),
      ...(job ? { job } : {}),
      ...(cfg.withinHours === undefined ? {} : { withinHours: cfg.withinHours }),
      ...(cfg.copies === undefined ? {} : { copies: cfg.copies }),
    });
    if (answer.status === "open") return ctx.park(humanTarget(provider.package, answer.id));
    if (answer.status === "none") throw new Error(`unknown_type: ${provider.package} holds no kind of work "${cfg.task}" on this server`);
    const out = answer.output;
    // The answer's pay in dollars, as this step's cost: the run's totals
    // count it, the model caps never do.
    return out.pay?.usd ? withUsage(out, { modelCalls: 0, usage: emptyUsage(), cost: out.pay.usd }) : out;
  },
});
