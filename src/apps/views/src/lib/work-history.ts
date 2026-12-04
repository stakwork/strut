import type { WorkerHistoryItem } from "@strut/kit";
import { isCode } from "./shown-fields";

/** Why an answer was sent back, said once in words, or nothing for one not
 *  sent back (or none to say: the badge alone says it was). What the
 *  task's own workflow told the worker (`said`: its reply's ask or title,
 *  in their language) speaks for a verdict that workflow gave (`byRun`),
 *  and for a `why` that is a code, never shown as it is. A person's `why`
 *  in words is written to the worker, so it wins. `fromReply`: the text is
 *  the reply's, so the row need not say it again. */
export function sentBackReason(review: WorkerHistoryItem["review"], said: string | undefined): { text: string; fromReply: boolean } | undefined {
  if (review?.verdict !== "rejected") return undefined;
  const why = review.why?.trim();
  const words = why && !isCode(why) ? why : undefined;
  if (said && (review.byRun || !words)) return { text: said, fromReply: true };
  return words ? { text: words, fromReply: false } : undefined;
}
