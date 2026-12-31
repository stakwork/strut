import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  actionRequiredCompletedMessage,
  actionRequiredPendingCount,
  parseActionRequired,
  type ActionRequired,
} from "./action-required.js";

const EPISTEMIC: ActionRequired = {
  v: 1,
  title: "Enable recurring epistemic checks",
  actions: [
    {
      id: "enable-epistemic-continuous-checks",
      title: "Enable the recurring schedule for epistemic-continuous-checks in Automations",
      why: "Recurring workflow automations require admin approval in Automations.",
      status: "pending",
      action_label: "Open Automations",
      action_url: "/?view=automations",
      feature_name: "Epistemic Continuous Checks",
      canvas_ref: "epistemic-graph/continuous-checks",
      details: [
        { label: "Workflow", value: "epistemic-continuous-checks", copyable: true },
        { label: "Schedule", value: "Every day at 08:00 UTC", copyable: true },
      ],
    },
  ],
};

describe("parseActionRequired", () => {
  it("parses a canonical payload from JSON string or object", () => {
    const fromJson = parseActionRequired(JSON.stringify(EPISTEMIC));
    assert.equal(fromJson.ok, true);
    if (fromJson.ok) assert.deepEqual(fromJson.data, EPISTEMIC);

    const fromObj = parseActionRequired(EPISTEMIC);
    assert.equal(fromObj.ok, true);
    if (fromObj.ok) assert.deepEqual(fromObj.data, EPISTEMIC);
  });

  it("tolerates fenced JSON, trailing commas, and field aliases", () => {
    const raw = [
      "```json",
      "{",
      '  "heading": "Manual approvals",',
      '  "items": [',
      "    {",
      '      "text": "Merge PR #42",',
      '      "reason": "Branch protection requires human merge.",',
      '      "status": "completed",',
      '      "actionLabel": "View PR",',
      '      "actionUrl": "https://github.com/stakwork/strut/pull/42",',
      '      "featureName": "Action Required",',
      '      "canvasRef": "canvas/123",',
      "    },",
      "  ],",
      "}",
      "```",
    ].join("\n");
    const parsed = parseActionRequired(raw);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.data.title, "Manual approvals");
    assert.equal(parsed.data.actions.length, 1);
    const a = parsed.data.actions[0]!;
    assert.equal(a.id, "a1");
    assert.equal(a.title, "Merge PR #42");
    assert.equal(a.why, "Branch protection requires human merge.");
    assert.equal(a.status, "done");
    assert.equal(a.action_label, "View PR");
    assert.equal(a.action_url, "https://github.com/stakwork/strut/pull/42");
    assert.equal(a.feature_name, "Action Required");
    assert.equal(a.canvas_ref, "canvas/123");
  });

  it("converts plain object details (including nested config) into readable key-value rows", () => {
    const parsed = parseActionRequired({
      title: "Schedule workflow",
      actions: [
        {
          id: "sched",
          title: "Enable epistemic-continuous-checks",
          status: "pending",
          details: {
            workflow: "epistemic-continuous-checks",
            trigger: { every: "day", at: "08:00 UTC" },
            tags: ["epistemic", "nightly"],
          },
        },
      ],
    });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.deepEqual(parsed.data.actions[0]!.details, [
      { label: "Workflow", value: "epistemic-continuous-checks", copyable: true },
      { label: "Trigger · Every", value: "day", copyable: true },
      { label: "Trigger · At", value: "08:00 UTC", copyable: true },
      { label: "Tags", value: "epistemic, nightly", copyable: true },
    ]);
  });

  it("drops unsafe action URLs such as javascript:", () => {
    const parsed = parseActionRequired({
      actions: [
        {
          id: "bad-url",
          title: "Check settings",
          action_url: "javascript:alert(1)",
        },
      ],
    });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.data.actions[0]!.action_url, undefined);
  });

  it("deduplicates missing or colliding action IDs", () => {
    const parsed = parseActionRequired([
      { id: "dup", title: "First" },
      { id: "dup", title: "Second" },
      "Third plain string action",
    ]);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.deepEqual(
      parsed.data.actions.map((a) => a.id),
      ["dup", "a2", "a3"],
    );
  });

  it("rejects empty, invalid JSON, or payloads with no valid actions", () => {
    assert.equal(parseActionRequired("").ok, false);
    assert.equal(parseActionRequired("not json").ok, false);
    assert.equal(parseActionRequired({ title: "Empty", actions: [] }).ok, false);
    assert.equal(parseActionRequired(42).ok, false);
  });
});

describe("actionRequired helpers", () => {
  it("counts pending items taking completedIds into account", () => {
    const parsed = parseActionRequired({
      actions: [
        { id: "a1", title: "One", status: "pending" },
        { id: "a2", title: "Two", status: "done" },
        { id: "a3", title: "Three", status: "pending" },
      ],
    });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(actionRequiredPendingCount(parsed.data), 2);
    assert.equal(actionRequiredPendingCount(parsed.data, ["a1"]), 1);
    assert.equal(actionRequiredPendingCount(parsed.data, new Set(["a1", "a3"])), 0);
  });

  it("formats a concise completion message for Jamie", () => {
    assert.equal(
      actionRequiredCompletedMessage({
        id: "enable-epistemic-continuous-checks",
        title: "Enable the recurring schedule for epistemic-continuous-checks in Automations",
      }),
      "I completed this step: Enable the recurring schedule for epistemic-continuous-checks in Automations (enable-epistemic-continuous-checks).",
    );
  });
});
