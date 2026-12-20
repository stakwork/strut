import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { INBOX_SEVERITIES, MESSAGE_STATUSES, MESSAGE_URGENCIES, type InboxPointer } from "../../../inbox.js";
import { messageDoor } from "./_shared.js";

export default defineStep({
  type: "message/update",
  effect: "write",
  description:
    "Update status, read/resolved timestamps, tags, priority score, or metadata (verdict, feedback, interaction state) on one `StrutMessage` node owned by the current actor.",
  input: z.object({
    id: z.string().trim().min(1).describe("Message id (StrutMessage ref_id)."),
    status: z.enum(MESSAGE_STATUSES).optional().describe("New status: scheduled | open | snoozed | done | archived."),
    urgency: z.enum(MESSAGE_URGENCIES).optional().describe("Urgency: fyi | action | urgent."),
    severity: z.enum(INBOX_SEVERITIES).optional().describe("Wire severity: info | normal | high | urgent."),
    readAt: z.string().nullable().optional().describe("ISO timestamp when read, or null to clear."),
    resolvedAt: z.string().nullable().optional().describe("ISO timestamp when resolved, or null to clear."),
    snoozeUntil: z.string().nullable().optional().describe("ISO timestamp to snooze until, or null to clear."),
    priorityScore: z.number().finite().nullable().optional().describe("Triage priority score, or null to clear."),
    tags: z.array(z.string()).nullable().optional().describe("Classification tags, or null to clear."),
    meta: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Metadata fields to merge into meta_json (keys set to null are removed)."),
    metaReplace: z.boolean().optional().describe("When true, replaces meta_json instead of merging."),
    title: z.string().trim().min(1).optional(),
    summary: z.string().nullable().optional(),
    pointer: z.record(z.string(), z.unknown()).nullable().optional(),
    replyKind: z.string().nullable().optional(),
    replyTarget: z.string().nullable().optional(),
    draftReply: z.string().nullable().optional(),
  }),
  output: z.object({
    message: z.any(),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    const { inbox, actor } = messageDoor("message/update", ctx);
    const updated = await inbox.update(actor, cfg.id, {
      ...(cfg.status !== undefined ? { status: cfg.status } : {}),
      ...(cfg.urgency !== undefined ? { urgency: cfg.urgency } : {}),
      ...(cfg.severity !== undefined ? { severity: cfg.severity } : {}),
      ...(cfg.readAt !== undefined ? { readAt: cfg.readAt } : {}),
      ...(cfg.resolvedAt !== undefined ? { resolvedAt: cfg.resolvedAt } : {}),
      ...(cfg.snoozeUntil !== undefined ? { snoozeUntil: cfg.snoozeUntil } : {}),
      ...(cfg.priorityScore !== undefined ? { priorityScore: cfg.priorityScore } : {}),
      ...(cfg.tags !== undefined ? { tags: cfg.tags } : {}),
      ...(cfg.meta !== undefined ? { meta: cfg.meta } : {}),
      ...(cfg.metaReplace !== undefined ? { metaReplace: cfg.metaReplace } : {}),
      ...(cfg.title !== undefined ? { title: cfg.title } : {}),
      ...(cfg.summary !== undefined ? { summary: cfg.summary } : {}),
      ...(cfg.pointer !== undefined ? { pointer: cfg.pointer as InboxPointer | null } : {}),
      ...(cfg.replyKind !== undefined ? { replyKind: cfg.replyKind } : {}),
      ...(cfg.replyTarget !== undefined ? { replyTarget: cfg.replyTarget } : {}),
      ...(cfg.draftReply !== undefined ? { draftReply: cfg.draftReply } : {}),
    });
    if (!updated) throw new Error(`message/update: message "${cfg.id}" not found`);
    return { message: updated };
  },
});
