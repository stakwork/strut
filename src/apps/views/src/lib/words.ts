import { taskErrorCode, useWords } from "@strut/kit";
import { WORKER_WORDS, type WorkerWords } from "./worker-words";

export { WORKER_WORDS, type WorkerWords };

/** A task refusal in words: the page's language's sentence for its code,
 *  else the server's own, its code dropped ("an admin decides who takes
 *  tasks here"; a type's check's reason, plans/human-steps.md §5.6.7 c). */
export function refusalText(err: Error, w: WorkerWords): string {
  const said = w.refusal(taskErrorCode(err) ?? "");
  if (said) return said;
  const text = err.message.replace(/^[a-z_]+:\s*/, "");
  return text ? text.charAt(0).toUpperCase() + text.slice(1) + (/[.!?]$/.test(text) ? "" : ".") : "";
}

/** A worker app's words, in the page's language. */
export const useWorkerWords = (): WorkerWords => useWords(WORKER_WORDS);
