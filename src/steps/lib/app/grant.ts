import { z } from "zod";
import { defineStep } from "../../../core.js";
import { requireApps } from "./_shared.js";

/**
 * A person's grant to one app (src/apps/grants.ts): a SEALED workflow its
 * pages may run — the assistant (`orchestrator`) for an app with a chat of
 * its own — or, with `automations`, the workflows whose schedules its pages
 * may manage (`grants.automations`: they run unattended, as their owner, so
 * only an admin accepts that card). Only as a proposal a person accepted
 * (`ctx.proposal`), as `meta/set-automation`: a direct tool call, a DAG
 * step, `meta/run-step` or a subflow is refused, so a model can ask for it
 * and never give it. The orchestrator's, job's and builder's templates
 * grant it and list it in `approve:`; Hive's Jamie chat and Peel's DM show
 * the card, and strut runs this on the person's yes, with them as
 * `ctx.actor`. The grant is on the app's name: the app's builder publishes
 * after it, and every later version keeps it.
 */
export default defineStep({
  type: "app/grant",
  description:
    "Ask a person to let an app's pages run a protected workflow (`orchestrator`, the assistant) as whoever opens it, or, with `automations`, manage those workflows' schedules. " +
    "The call becomes a proposal the person approves (an admin, for `automations`). Ask when a publish is refused for a sealed workflow or a `grants.automations` entry, with the names it gave; publish again once approved.",
  input: z
    .object({
      name: z.string().min(1).describe("The app's name."),
      workflow: z.string().min(1).optional().describe("The protected workflow its pages may run; `orchestrator` when omitted."),
      automations: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe("Instead of `workflow`: workflows (a name or a `*` glob, e.g. \"acme/ops/*\") whose schedules its pages may manage."),
    })
    .refine((q) => !(q.workflow && q.automations), { message: "app/grant takes `workflow` or `automations`, not both: ask for each on a card of its own" }),
  output: z.any(),
  async approver(cfg) {
    return cfg.automations ? "admin" : undefined;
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
    return { app: cfg.name, ...(await apps.grant(cfg.name, cfg.workflow ?? "orchestrator", opts)) };
  },
});
