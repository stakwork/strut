import { z } from "zod";
import { defineStep, type StepContext } from "../../core.js";
import type { StrutCapabilities } from "../../capabilities.js";
import {
  INBOX_KEY_MAX,
  INBOX_KIND_MAX,
  INBOX_SEVERITIES,
  INBOX_SUMMARY_MAX,
  INBOX_TITLE_MAX,
  MESSAGE_STATUSES,
  MESSAGE_URGENCIES,
  type InboxPointer,
} from "../../inbox.js";

const EXAMPLE = `- id: notify
  type: deliver
  config:
    title: "Nightly backup failed"
    summary: "The backup of {{ input.database }} stopped with an error."
    severity: high
    dedupeKey: "backup:{{ input.database }}"`;

export default defineStep({
  type: "deliver",
  effect: "write",
  description: `Deliver a durable message to a person's inbox (GET /inbox, GET /inbox/changes) and push its compact event envelope onto their connected GET /rooms socket. Defaults to the run's actor when \`to\` is omitted. When \`dedupeKey\` is provided, updates the existing message in place (preserving its id and createdAt) and advances its persistent sequence cursor.\n\n${EXAMPLE}`,
  input: z.object({
    to: z.string().trim().min(1).max(512).optional().describe("Recipient actor id; defaults to the run's actor."),
    title: z.string().trim().min(1).max(INBOX_TITLE_MAX).describe("Short message or alert title."),
    summary: z.string().trim().max(INBOX_SUMMARY_MAX).optional().describe("Short body or summary."),
    kind: z
      .string()
      .trim()
      .min(1)
      .max(INBOX_KIND_MAX)
      .default("alert")
      .describe("Message kind: proposal | job | run | commitment | mention | alert | system (or custom)."),
    severity: z.enum(INBOX_SEVERITIES).default("normal").describe("Severity: info | normal | high | urgent."),
    dedupeKey: z
      .string()
      .trim()
      .min(1)
      .max(INBOX_KEY_MAX)
      .optional()
      .describe("Optional per-recipient upsert key; updates the existing message in place and advances its sequence number."),
    pointer: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Structured pointer (e.g. { proposalId, jobId, session, about })."),
    origin: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .optional()
      .describe("Origin server URL; defaults to this server's STRUT_PUBLIC_URL when set."),
    originId: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .optional()
      .describe("Optional remote message id when ingesting a message from another server."),
    urgency: z
      .enum(MESSAGE_URGENCIES)
      .optional()
      .describe("Optional graph urgency override: fyi | action | urgent."),
    status: z
      .enum(MESSAGE_STATUSES)
      .optional()
      .describe("Optional initial status (default open): scheduled | open | snoozed | done | archived."),
    priorityScore: z.number().finite().optional().describe("Optional triage priority score."),
    tags: z.array(z.string()).optional().describe("Optional classification tags."),
    meta: z.record(z.string(), z.unknown()).optional().describe("Optional extensible metadata object."),
    aboutRefIds: z.array(z.string()).optional().describe("Optional graph node ref_ids to link via ABOUT edges."),
  }),
  output: z.object({
    id: z.string(),
    seq: z.number().int(),
    created: z.boolean(),
    message: z.any(),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    const inbox = ctx?.services?.inbox;
    if (!inbox) {
      throw new Error("deliver step requires strut's inbox service (ctx.services.inbox); the standard strut server provides it.");
    }
    const to = cfg.to ?? ctx?.actor;
    if (!to) {
      throw new Error("deliver: no recipient — set 'to' or run as an actor");
    }
    const { message, created } = await inbox.deliver({
      to,
      title: cfg.title,
      ...(cfg.summary !== undefined ? { summary: cfg.summary } : {}),
      kind: cfg.kind,
      severity: cfg.severity,
      ...(cfg.urgency !== undefined ? { urgency: cfg.urgency } : {}),
      ...(cfg.status !== undefined ? { status: cfg.status } : {}),
      ...(cfg.dedupeKey !== undefined ? { dedupeKey: cfg.dedupeKey } : {}),
      ...(cfg.pointer !== undefined ? { pointer: cfg.pointer as InboxPointer } : {}),
      ...(cfg.origin !== undefined ? { origin: cfg.origin } : {}),
      ...(cfg.originId !== undefined ? { originId: cfg.originId } : {}),
      ...(cfg.priorityScore !== undefined ? { priorityScore: cfg.priorityScore } : {}),
      ...(cfg.tags !== undefined ? { tags: cfg.tags } : {}),
      ...(cfg.meta !== undefined ? { meta: cfg.meta } : {}),
      ...(cfg.aboutRefIds !== undefined ? { aboutRefIds: cfg.aboutRefIds } : {}),
      ...(ctx?.actor ? { sender: ctx.actor } : {}),
    });
    return { id: message.id, seq: message.seq, created, message };
  },
});
