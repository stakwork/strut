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

/** A checklist's state for each of an ACP plan entry's. */
const PLAN_STATES: Record<string, "todo" | "doing" | "done"> = { pending: "todo", in_progress: "doing", completed: "done" };

/**
 * The update a coding agent's plan makes: ACP's `plan` session update
 * (agentclientprotocol.com, "Agent Plan"), its to-do list, which Claude
 * Code's task tools and any ACP agent's plan arrive as and acp/prompt reads.
 * Its entries are the checklist and the step in progress (else the next,
 * else the last) is the line. A plan comes whole each time, as `items` is
 * sent. One longer than `items` takes is the 8 entries from the one before
 * the first that is not done. Undefined for a plan with no entries.
 *
 * `earlier`: the texts of the plan an earlier turn of the same thread left
 * (`planTexts`). An agent that keeps its list across turns (Claude Code)
 * sends those steps again; each one is marked `earlier: true`, first, and
 * left out of the 8 (the last EARLIER_MAX of them are kept). A plan with no
 * step of its own is sent as it is, unmarked.
 */
export function planUpdate(entries: unknown, runId: string | undefined, earlier?: ReadonlySet<string>): JobUpdateInput | undefined {
  const all = planItems(entries);
  if (!all.length) return undefined;
  const old = earlier?.size ? all.filter((i) => earlier.has(i.text)) : [];
  const own = old.length && old.length < all.length ? all.filter((i) => !earlier!.has(i.text)) : all;
  const next = own.findIndex((i) => i.state !== "done");
  const from = Math.max(0, Math.min((next < 0 ? own.length : next) - 1, own.length - 8));
  const title = (own.find((i) => i.state === "doing") ?? own.find((i) => i.state === "todo") ?? own.at(-1)!).text;
  const update = statusUpdate({ title, items: own.slice(from, from + 8) }, runId);
  if (!update || own === all) return update;
  const items = [...old.slice(-EARLIER_MAX).map((i) => ({ ...i, earlier: true })), ...(update.detail!["items"] as unknown[])];
  return { ...update, detail: { ...update.detail, items } };
}

/** At most this many steps of earlier turns ride along on a plan. */
export const EARLIER_MAX = 20;

/** The texts of a plan's entries, all of them, as `planUpdate` reads them: what a turn leaves for the next one's `earlier`. */
export function planTexts(entries: unknown): string[] {
  return planItems(entries).map((i) => i.text);
}

function planItems(entries: unknown): Array<{ text: string; state: "todo" | "doing" | "done" }> {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((e: { content?: unknown; status?: unknown } | null) => {
    const text = typeof e?.content === "string" ? e.content.trim().slice(0, 200) : "";
    const state = PLAN_STATES[String(e?.status)];
    return text && state ? [{ text, state }] : [];
  });
}

/**
 * Progress (plans/live-feeds.md §4): `job.update { kind: "status", id:
 * <runId>, title, detail? }` to the run's JOB — its host's callback and
 * `job/updates` — so a person watching sees "drafting round 2" instead of
 * nothing until the turn ends. One current status per run: a newer one
 * replaces it. With `items`, it carries the turn's checklist too
 * (`detail.items`), sent whole each time, as a to-do list is rewritten: no
 * item ids to keep straight. A workflow writes it between its steps; the
 * job and builder agents are granted it to narrate a long turn. A turn on a
 * coding agent over ACP has its agent's own plan as the list too
 * (`planUpdate`). Nothing without a job.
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
