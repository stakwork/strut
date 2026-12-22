import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireApps } from "./_shared.js";

/**
 * A person's grant to one app (src/apps/grants.ts): a SEALED workflow its
 * pages may run — the assistant (`orchestrator`) for an app with a chat of
 * its own — or, with `automations`, the workflows whose schedules its pages
 * may manage (`grants.automations`: they run unattended, as their owner, so
 * only an admin accepts that card), or, with `step`, a protected step its
 * pages may call (`proposal/decide`: only an admin accepts that card). Only
 * as a proposal a person accepted (`ctx.proposal`), as `meta/set-automation`:
 * a direct tool call, a DAG step, `meta/run-step` or a subflow is refused, so
 * a model can ask for it and never give it. The orchestrator's, job's and
 * builder's templates grant it and list it in `approve:`; Hive's Jamie chat
 * and Peel's DM show the card, and strut runs this on the person's yes, with
 * them as `ctx.actor`. The grant is on the app's name: the app's builder
 * publishes after it, and every later version keeps it.
 */
export default defineStep({
  type: "app/grant",
  description:
    "Let an app's pages talk to a protected workflow — the assistant, `orchestrator` — as whoever opens the app, or, with `automations`, manage those workflows' schedules, or, with `step`, call a protected step such as `proposal/decide`. " +
    "Only on a person's yes: the call becomes a proposal the person approves (an admin, for `automations` and `step`), and the grant is made then. Ask for it when a build or runtime refusal reports that an app needs it " +
    "(its publish was refused for naming a sealed workflow, a protected step, or a grants.automations entry the live version does not hold), with the names the refusal gave; once approved, publish again. " +
    "Returns { app, workflow, by, at }, { app, automations, by, at }, or { app, step, by, at }.",
  input: z
    .object({
      name: z.string().min(1).describe("The app's name, as the build named it."),
      workflow: z.string().min(1).optional().describe("The protected workflow the app's pages may run: `orchestrator`, the assistant (the default when `automations` and `step` are left out)."),
      automations: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe("Instead of `workflow`: the workflows (a name, or a `*` glob such as \"acme/ops/*\") whose schedules the app's pages may manage — the grants.automations a publish was refused for."),
      step: z
        .string()
        .min(1)
        .optional()
        .describe("Instead of `workflow` or `automations`: a protected step the app's pages may call, such as `proposal/decide`."),
    })
    .refine((q) => [q.workflow, q.automations, q.step].filter(Boolean).length <= 1, {
      message: "app/grant takes one of `workflow`, `automations` or `step`: ask for each on a card of its own",
    }),
  output: z.any(),
  async approver(cfg) {
    return cfg.automations || cfg.step ? "admin" : undefined;
  },
  async describe(cfg) {
    const actions = { accept: "Grant", reject: "Don't grant" };
    if (cfg.automations) {
      const [one] = cfg.automations;
      return {
        title: `Let app ${cfg.name} manage the schedules of ${cfg.automations.length === 1 ? one : `${cfg.automations.length} workflows`}`,
        summary: "Schedules run unattended, as each workflow's owner.",
        fields: [{ label: "Workflows", value: cfg.automations.join(", ") }],
        actions,
      };
    }
    if (cfg.step) {
      const what = cfg.step === "proposal/decide" ? "approve and reject proposals for whoever opens it" : `call ${cfg.step}`;
      return {
        title: `Let app ${cfg.name} ${what}`,
        ...(cfg.step === "proposal/decide" ? { summary: "Its pages will be able to accept or reject proposals as the viewer." } : {}),
        fields: [{ label: "Step", value: cfg.step, kind: "ref" as const }],
        actions,
      };
    }
    const workflow = cfg.workflow ?? "orchestrator";
    const what = workflow === "orchestrator" ? "talk to the assistant" : `run ${workflow}`;
    return { title: `Let app ${cfg.name} ${what} as whoever opens it`, fields: [{ label: "Workflow", value: workflow, kind: "ref" }], actions };
  },
  async run(cfg, ctx) {
    if (!ctx.proposal) {
      throw new Error(
        "app/grant runs only as a proposal a person accepted: a person makes this grant, never a tool call. A build says in its reply that the app needs it; " +
          "the assistant, which holds app/grant behind the person's approval, asks for it.",
      );
    }
    const apps = requireApps(ctx.services);
    const opts = { ...(ctx.actor ? { by: ctx.actor } : {}), proposal: ctx.proposal.id };
    if (cfg.automations) {
      const made = [];
      for (const w of cfg.automations) made.push(await apps.grant(cfg.name, w, { ...opts, kind: "automations" }));
      const { at, by, proposal } = made[0]!;
      return { app: cfg.name, automations: cfg.automations, at, ...(by ? { by } : {}), proposal };
    }
    if (cfg.step) {
      const made = await apps.grant(cfg.name, cfg.step, { ...opts, kind: "steps" });
      return { app: cfg.name, step: cfg.step, at: made.at, ...(made.by ? { by: made.by } : {}), ...(made.proposal ? { proposal: made.proposal } : {}) };
    }
    return { app: cfg.name, ...(await apps.grant(cfg.name, cfg.workflow ?? "orchestrator", opts)) };
  },
});
