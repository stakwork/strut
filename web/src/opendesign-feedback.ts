// OpenDesign board ↔ host postMessage feedback bridge (Contract §3).
//
// A rendered OpenDesign `board.html` opened inside ArtifactViewer posts
// `{ type: "strut:opendesign:feedback", boardTitle, page, markdown, pins }`
// to `window.parent`. When a host can deliver that feedback to Jamie,
// ArtifactViewer verifies the message came from its own HTML iframe's
// `contentWindow`, replies with `{ type: "strut:opendesign:ack" }` (so the
// board shows its "Sent to Jamie" toast instead of falling back to the copy
// modal), and forwards `markdown` through `onFeedback`.

export const OPENDESIGN_FEEDBACK_TYPE = "strut:opendesign:feedback";
export const OPENDESIGN_ACK_TYPE = "strut:opendesign:ack";

export interface OpenDesignFeedbackMessage {
  type: typeof OPENDESIGN_FEEDBACK_TYPE;
  markdown: string;
  boardTitle?: string;
  page?: string;
  pins?: unknown[];
}

export interface FeedbackFrameWindow {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface PrefillState {
  id: string;
  text: string;
}

/** Validate a `message` event against the artifact iframe's `contentWindow`,
 *  reply with `strut:opendesign:ack`, and forward `markdown` to `onFeedback`.
 *  Returns true when handled, false when ignored. */
export function handleOpenDesignFeedbackMessage(
  event: { source: unknown; data: unknown },
  frameWindow: FeedbackFrameWindow | null,
  onFeedback: (markdown: string) => void,
): boolean {
  if (!frameWindow || event.source !== frameWindow) return false;
  const data = event.data;
  if (!data || typeof data !== "object") return false;
  const msg = data as Record<string, unknown>;
  if (msg.type !== OPENDESIGN_FEEDBACK_TYPE) return false;
  if (typeof msg.markdown !== "string") return false;
  try {
    frameWindow.postMessage({ type: OPENDESIGN_ACK_TYPE }, "*");
  } catch {
    // Frame may have navigated or closed; still deliver feedback to host.
  }
  onFeedback(msg.markdown);
  return true;
}

/** Merge a composer prefill into an app's `toolInput` without clobbering
 *  existing deep-link fields (such as Jamie's `session`). */
export function withPrefillToolInput(
  base: Record<string, string> | undefined,
  prefill: PrefillState | null,
): Record<string, string> | undefined {
  if (!prefill) return base;
  return { ...(base ?? {}), prefill: prefill.text, prefillId: prefill.id };
}
