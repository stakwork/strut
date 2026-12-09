import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { GROUP_MAX, GROUP_STATUSES, LEASE_STATUSES, MARK_DOS, VERDICTS } from "../../../tasks/task-store.js";
import { appsOf, workerCall } from "./_shared.js";

/** What a rejection asks of one file: `replace`, `remove`, or `add` one after it. */
const MARK = { do: z.enum(MARK_DOS), why: z.string().optional() };
/** One file of a kept task, as its worker reads it: on a fix, the mark its
 *  rejection put on it, until it is done. */
const KEPT_FILE = z.object({ name: z.string(), mediaType: z.string(), size: z.number(), path: z.string(), mark: z.object(MARK).optional() });

/**
 * The worker's own tasks here, newest first (plans/human-steps.md §5.1):
 * their dashboard's history — each task's type, when they took it and when
 * it left their hand, how it ended, and for a paid answer what it earned,
 * when its hold ends and whether it was taken back — and what the run
 * replied after their answer (`task/reply`). Only this app's types, only
 * their own leases, and never the run, whether it was a test, or why an
 * earning was taken back (§7.2: a worker cannot tell a test) — except
 * staff's verdict on an answer and its why (§9.6), which is what to fix.
 * The groups a run put their tasks in (`task/reply`'s `group`): `groups`
 * lists theirs, `group` reads every answer of one.
 * KEPT tasks (docs/tasks.md "Kept tasks"): `kept` lists theirs, in progress
 * and handed in; `lease` reads one with every file.
 */
export default defineStep({
  type: "task/history",
  effect: "read",
  worker: true,
  description:
    "A WORKER's page lists its viewer's own tasks here, newest first (the kit's useTaskHistory): { items: [{ lease, type, ask?, taken, closed?, status, earned? }] } — ask: what the task asked, as they saw it; " +
    "status open (in hand) | submitted (answered) | skipped | expired (ran out or closed); earned { msat, releases, takenBack? } on a paid answer: what it earned, when its hold ends (then it can be withdrawn), and takenBack when it was taken back; " +
    "reply { show?, files?, at } on an answer the workflow replied to (its task/reply step): what it told them, and files [{ name, mediaType, size, path }] they open with task/file { lease, path } — poll it after an answer to wait for one. " +
    "group: the group the workflow put the task in (task/reply's group: a book, a batch); review { verdict: ok | rejected, why?, marks?, at, byRun? } on an answer staff reviewed — a rejection's why is what to fix, and its marks [{ path, do: replace | remove | add, why? }] which of the answer's files to retake, take off, or add a page after; byRun: true when the task's own workflow gave the verdict with its reply (task/reply's verdict), whose reply is then the message to the worker. " +
    "Only the task types this app draws — with all: true, those of every app the viewer can open here — at most the 50 newest; with group, every answer of theirs in that group instead (at most 1000). " +
    "groups: true adds groups: [{ group, type, tasks, answers, ok, rejected, unreviewed, first, last, status, statusAt?, why? }], their own groups (only their own answers counted), the one with the newest task first; status open | done as staff set it, when and why. " +
    "kept: true lists their KEPT tasks instead (a task type saved keep; the kit's useKept), in progress (status open) and handed in, newest first, at most 200 — each with kept { count, first?, answer?, from? }: how many files it holds and the first of them, the answer saved so far or given, the handed-in lease it was started from (this one is its fix). " +
    "lease: one task of theirs by its lease, a kept one with kept.files, every file in order [{ name, mediaType, size, path, mark? }], read with task/file { lease, path } — on a fix, mark { do, why? } is what the rejection asked of that file, until it is replaced or removed or a save says done. Only an app page's own call, as its viewer.",
  input: z.object({
    all: z.boolean().optional(),
    group: z.string().min(1).max(GROUP_MAX).optional(),
    groups: z.boolean().optional(),
    kept: z.boolean().optional().describe("Their kept tasks (a type saved keep), in progress and handed in, in place of the newest 50."),
    lease: z.string().min(1).max(200).optional().describe("One task of theirs, by its lease: a kept one comes with every file."),
  }),
  output: z.object({
    items: z.array(
      z.object({
        lease: z.string(),
        type: z.string(),
        ask: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
        taken: z.number(),
        closed: z.number().optional(),
        status: z.enum(LEASE_STATUSES),
        earned: z.object({ msat: z.number(), releases: z.number(), takenBack: z.literal(true).optional() }).optional(),
        pending: z.object({ msat: z.number() }).optional(),
        reply: z
          .object({
            show: z.record(z.string(), z.unknown()).optional(),
            files: z.array(z.object({ name: z.string(), mediaType: z.string(), size: z.number(), path: z.string() })).optional(),
            at: z.number(),
          })
          .optional(),
        group: z.string().optional(),
        review: z
          .object({ verdict: z.enum(VERDICTS), why: z.string().optional(), marks: z.array(z.object({ path: z.string(), ...MARK })).optional(), at: z.number(), byRun: z.literal(true).optional() })
          .optional(),
        feedback: z
          .object({
            kind: z.enum(["practice", "check"]),
            passed: z.boolean(),
            expected: z.unknown().optional(),
            explain: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
            note: z.string().optional(),
          })
          .optional(),
        kept: z
          .object({
            count: z.number(),
            first: KEPT_FILE.optional(),
            answer: z.unknown().optional(),
            from: z.string().optional(),
            files: z.array(KEPT_FILE).optional(),
          })
          .optional(),
      }),
    ),
    groups: z
      .array(
        z.object({
          group: z.string(),
          type: z.string(),
          tasks: z.number(),
          answers: z.number(),
          ok: z.number(),
          rejected: z.number(),
          unreviewed: z.number(),
          first: z.number(),
          last: z.number(),
          status: z.enum(GROUP_STATUSES).optional(),
          statusAt: z.number().optional(),
          why: z.string().optional(),
        }),
      )
      .optional(),
  }),
  async run(cfg, ctx?: StepContext) {
    const call = workerCall("task/history", ctx);
    // A host's own store may keep no history: none to show.
    return call.tasks.history
      ? call.tasks.history(call.actor, {
          ...(await appsOf(call, cfg.all)),
          ...(cfg.group ? { group: cfg.group } : {}),
          ...(cfg.groups ? { groups: true } : {}),
          ...(cfg.kept ? { kept: true } : {}),
          ...(cfg.lease ? { lease: cfg.lease } : {}),
        })
      : { items: [], ...(cfg.groups ? { groups: [] } : {}) };
  },
});
