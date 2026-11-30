import { z } from "zod";
import { defineStep } from "../../../core.js";
import type { JobsCapability, JobUpdateInput } from "../../../jobs.js";

const statusInput = z.object({
  title: z.string().min(1).max(500).describe("The line, in the person's words: what is happening now."),
  items: z
    .array(
      z.object({
        text: z.string().min(1).max(200).describe("One step, in the person's words."),
        state: z.enum(["todo", "doing", "done"]),
      }),
    )
    .min(1)
    .max(8)
    .optional()
    .describe("The turn's steps, in order, each `todo`, `doing` or `done`: the whole list, every call."),
  detail: z.record(z.string(), z.unknown()).optional().describe("Small and optional: `{ round: 2, of: 4 }`."),
});

/** How a call of this step shows on a run's log: a workflow's step, or an
 *  agent's tool (named by `toolNameFor`, `/` → `_`). */
export const STATUS_STEP_TYPES: ReadonlySet<string> = new Set(["job/status", "tool:job_status"]);

/** The update a call makes, from its input as the call gave it: what the
 *  step sends, and what `strut/run-workflow` relays from a call it reads on
 *  a peer's run. Undefined for an input the step refuses. */
export function statusUpdate(input: unknown, runId: string | undefined): JobUpdateInput | undefined {
  const cfg = statusInput.safeParse(input);
  if (!cfg.success) return undefined;
  const detail = cfg.data.items ? { ...cfg.data.detail, items: cfg.data.items } : cfg.data.detail;
  return {
    kind: "status",
    ...(runId ? { id: runId, runId } : {}),
    title: cfg.data.title,
    ...(detail ? { detail } : {}),
  };
}

/**
 * Progress (plans/live-feeds.md §4): `job.update { kind: "status", id:
 * <runId>, title, detail? }` to the run's JOB — its host's callback and
 * `job/updates` — so a person watching sees "drafting round 2" instead of
 * nothing until the turn ends. One current status per run: a newer one
 * replaces it. With `items`, it carries the turn's checklist too
 * (`detail.items`), sent whole each time, as a to-do list is rewritten: no
 * item ids to keep straight. A workflow writes it between its steps; the
 * job and builder agents are granted it to narrate a long turn. Nothing
 * without a job.
 */
export default defineStep({
  type: "job/status",
  description:
    `Show the person watching this job (its card, an app's page) what the turn is doing: one line, and with \`items\` the turn's checklist, ` +
    `its steps in order and where each stands: { sent }. They see nothing else until the turn ends. ` +
    `On a turn of more than one step, call it FIRST, before any other tool, then again each time a step moves on. ` +
    `Each call replaces the last, so send the whole list every time. Nothing happens on a run with no job.`,
  input: statusInput,
  output: z.object({ sent: z.boolean(), job: z.string().optional() }),
  async run(cfg, ctx) {
    const job = ctx?.job;
    const notify = (ctx?.services as { jobs?: JobsCapability } | undefined)?.jobs?.notify;
    const update = statusUpdate(cfg, ctx?.runId);
    if (!job || !notify || !update) return { sent: false };
    notify(job, update);
    return { sent: true, job };
  },
});
