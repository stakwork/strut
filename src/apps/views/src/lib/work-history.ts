import type { WorkerHistoryItem } from "@strut/kit";

/** What a sent-back answer tells its worker to fix, or nothing for one not
 *  sent back. When the task's own workflow sent it back (`review.byRun`, its
 *  `task/reply` with a verdict), what that reply SAYS (`said`: its ask or
 *  title, in the worker's language) is the message — the run wrote it for
 *  them, while its `why` is the run's record and may be a code. A person's
 *  `why` is written to the worker. `fromReply`: the line is the reply's
 *  words, so the reply's own line need not repeat them. */
export function fixLine(review: WorkerHistoryItem["review"], said: string | undefined): { text: string; fromReply: boolean } | undefined {
  if (review?.verdict !== "rejected") return undefined;
  if (review.byRun && said) return { text: said, fromReply: true };
  const why = review.why?.trim();
  return why ? { text: why, fromReply: false } : undefined;
}
