import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  OPENDESIGN_ACK_TYPE,
  OPENDESIGN_FEEDBACK_TYPE,
  handleOpenDesignFeedbackMessage,
  withPrefillToolInput,
  type FeedbackFrameWindow,
} from "./opendesign-feedback.js";

function makeFrame(): { win: FeedbackFrameWindow; sent: Array<{ message: unknown; targetOrigin: string }> } {
  const sent: Array<{ message: unknown; targetOrigin: string }> = [];
  const win: FeedbackFrameWindow = {
    postMessage(message, targetOrigin) {
      sent.push({ message, targetOrigin });
    },
  };
  return { win, sent };
}

describe("OpenDesign postMessage feedback bridge", () => {
  it("acknowledges strut:opendesign:feedback from the artifact iframe and invokes onFeedback", () => {
    const { win, sent } = makeFrame();
    const received: string[] = [];
    const md = 'Design board feedback — "Peel floating call pill" (Page 1):\n1. [S1 / Call window] `button.leave` — Tighter radius.';

    const handled = handleOpenDesignFeedbackMessage(
      {
        source: win,
        data: {
          type: OPENDESIGN_FEEDBACK_TYPE,
          boardTitle: "Peel floating call pill",
          page: "Page 1",
          markdown: md,
          pins: [{ id: "p1", text: "Tighter radius." }],
        },
      },
      win,
      (m) => received.push(m),
    );

    assert.equal(handled, true);
    assert.deepEqual(sent, [{ message: { type: OPENDESIGN_ACK_TYPE }, targetOrigin: "*" }]);
    assert.deepEqual(received, [md]);
  });

  it("ignores messages from any source other than the artifact iframe contentWindow", () => {
    const { win, sent } = makeFrame();
    const other = makeFrame().win;
    const received: string[] = [];

    for (const source of [other, null, undefined, {}]) {
      const handled = handleOpenDesignFeedbackMessage(
        { source, data: { type: OPENDESIGN_FEEDBACK_TYPE, markdown: "spoofed" } },
        win,
        (m) => received.push(m),
      );
      assert.equal(handled, false);
    }

    assert.equal(sent.length, 0);
    assert.equal(received.length, 0);
  });

  it("ignores messages when frameWindow is null", () => {
    const received: string[] = [];
    const handled = handleOpenDesignFeedbackMessage(
      { source: null, data: { type: OPENDESIGN_FEEDBACK_TYPE, markdown: "hello" } },
      null,
      (m) => received.push(m),
    );
    assert.equal(handled, false);
    assert.equal(received.length, 0);
  });

  it("ignores non-feedback messages and malformed payloads", () => {
    const { win, sent } = makeFrame();
    const received: string[] = [];

    const badPayloads: unknown[] = [
      null,
      undefined,
      "strut:opendesign:feedback",
      {},
      { type: "other:message", markdown: "x" },
      { type: OPENDESIGN_FEEDBACK_TYPE },
      { type: OPENDESIGN_FEEDBACK_TYPE, markdown: 123 },
      { type: OPENDESIGN_FEEDBACK_TYPE, markdown: null },
    ];

    for (const data of badPayloads) {
      assert.equal(handleOpenDesignFeedbackMessage({ source: win, data }, win, (m) => received.push(m)), false);
    }

    assert.equal(sent.length, 0);
    assert.equal(received.length, 0);
  });

  it("still delivers feedback if replying with ack throws", () => {
    const win: FeedbackFrameWindow = {
      postMessage() {
        throw new Error("frame closed");
      },
    };
    const received: string[] = [];

    const handled = handleOpenDesignFeedbackMessage(
      { source: win, data: { type: OPENDESIGN_FEEDBACK_TYPE, markdown: "feedback text" } },
      win,
      (m) => received.push(m),
    );

    assert.equal(handled, true);
    assert.deepEqual(received, ["feedback text"]);
  });

  it("withPrefillToolInput preserves existing toolInput keys and adds prefill + prefillId", () => {
    const base = { session: "alice/c1" };
    assert.equal(withPrefillToolInput(base, null), base);
    assert.equal(withPrefillToolInput(undefined, null), undefined);

    const merged = withPrefillToolInput(base, { id: "od-1", text: "Fix button spacing" });
    assert.deepEqual(merged, {
      session: "alice/c1",
      prefill: "Fix button spacing",
      prefillId: "od-1",
    });
    // Does not mutate base
    assert.deepEqual(base, { session: "alice/c1" });

    assert.deepEqual(withPrefillToolInput(undefined, { id: "od-2", text: "New chat feedback" }), {
      prefill: "New chat feedback",
      prefillId: "od-2",
    });
  });
});
