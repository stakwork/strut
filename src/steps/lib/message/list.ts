import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { INBOX_DEFAULT_LIMIT, INBOX_READ_MAX, MESSAGE_STATUSES } from "../../../inbox.js";
import { messageDoor } from "./_shared.js";

export default defineStep({
  type: "message/list",
  effect: "read",
  description:
    "List inbox messages (`StrutMessage` nodes) for the current actor, newest first: `{ messages, cursor, more? }`. Filter by `kind`, `status`, `origin`, `unreadOnly`, or `beforeSeq`.",
  input: z.object({
    kind: z.string().trim().min(1).optional().describe("Filter by message kind (alert, job, proposal, etc.)."),
    status: z.enum(MESSAGE_STATUSES).optional().describe("Filter by status: scheduled | open | snoozed | done | archived."),
    origin: z.string().trim().min(1).optional().describe("Filter by origin server URL."),
    unreadOnly: z.boolean().optional().describe("Only return messages without readAt."),
    beforeSeq: z.number().int().positive().optional().describe("Pagination cursor: return messages with seq < beforeSeq."),
    limit: z.number().int().min(1).max(INBOX_READ_MAX).default(INBOX_DEFAULT_LIMIT),
  }),
  output: z.object({
    messages: z.array(z.any()),
    cursor: z.string(),
    more: z.literal(true).optional(),
  }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    const { inbox, actor } = messageDoor("message/list", ctx);
    return inbox.listRecords(actor, {
      ...(cfg.kind ? { kind: cfg.kind } : {}),
      ...(cfg.status ? { status: cfg.status } : {}),
      ...(cfg.origin ? { origin: cfg.origin } : {}),
      ...(cfg.unreadOnly ? { unreadOnly: true } : {}),
      ...(cfg.beforeSeq ? { beforeSeq: cfg.beforeSeq } : {}),
      limit: cfg.limit,
    });
  },
});
