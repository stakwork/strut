import type { ActionRequired } from "@strut/kit";

export const EPISTEMIC_SCHEDULE_ACTION_REQUIRED: ActionRequired = {
  v: 1,
  title: "Enable recurring epistemic checks",
  actions: [
    {
      id: "enable-epistemic-continuous-checks",
      title: "Enable the recurring schedule for epistemic-continuous-checks in Automations",
      why: "Recurring workflow automations require an admin to enable the schedule in Automations before Strut runs them automatically.",
      status: "pending",
      action_label: "Open Automations",
      action_url: "/?view=automations",
      feature_name: "Epistemic Continuous Checks",
      canvas_ref: "epistemic-graph/continuous-checks",
      details: [
        { label: "Workflow", value: "epistemic-continuous-checks", copyable: true },
        { label: "Schedule", value: "Every day at 08:00 UTC", copyable: true },
        { label: "Input · scope", value: "active-claims", copyable: true },
        { label: "Input · maxRuns", value: "25", copyable: true },
      ],
    },
  ],
};

export const MIXED_ACTION_REQUIRED: ActionRequired = {
  v: 1,
  title: "Release checklist",
  summary: "Two manual approvals are required before the rollout finishes.",
  actions: [
    {
      id: "merge-pr-1540",
      title: "Approve and merge PR #1540 in stakwork/strut",
      why: "Branch protection requires a human reviewer to merge pull requests to main.",
      status: "done",
      action_label: "View PR #1540",
      action_url: "https://github.com/stakwork/strut/pull/1540",
      feature_name: "Action Required Card",
    },
    {
      id: "enable-epistemic-continuous-checks",
      title: "Enable the recurring schedule for epistemic-continuous-checks in Automations",
      why: "Recurring workflow schedules cannot be activated by a job directly without admin approval.",
      status: "pending",
      action_label: "Open Automations",
      action_url: "/?view=automations",
      feature_name: "Epistemic Continuous Checks",
      details: [
        { label: "Workflow", value: "epistemic-continuous-checks", copyable: true },
        { label: "Schedule", value: "Every day at 08:00 UTC", copyable: true },
      ],
    },
  ],
};
