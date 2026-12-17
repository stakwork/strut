// The gallery's plan charts, in the shapes real plan jobs keep (`job/plan`'s
// items): most plans are a line of a few items; some fork, two items after
// the same one, and leave a couple for later.
import type { PlanChartItem } from "@strut/kit";

/** Nine items in a line, three done, the fourth under way. */
export const LINE_PLAN: PlanChartItem[] = [
  { id: "voices", title: "Pick a voice", state: "done", after: [], jobs: ["j-voices"] },
  { id: "wake", title: "Wake it by name", state: "done", after: ["voices"], jobs: ["j-wake"] },
  { id: "calls", title: "Answer calls", state: "done", after: ["wake"], jobs: ["j-calls"] },
  { id: "notes", title: "Take notes during a call", state: "planned", after: ["calls"], jobs: ["j-notes"] },
  { id: "reminders", title: "Set reminders by voice", state: "planned", after: ["notes"] },
  { id: "messages", title: "Read new messages aloud", state: "planned", after: ["reminders"] },
  { id: "replies", title: "Reply by voice", state: "planned", after: ["messages"] },
  { id: "quiet", title: "Quiet hours", state: "planned", after: ["replies"] },
  { id: "settings", title: "One settings page", state: "planned", after: ["quiet"] },
];

/** Eight items: two after the first, joined again, one dropped, two for later. */
export const FORK_PLAN: PlanChartItem[] = [
  { id: "pin", title: "Pin a message", state: "done", after: [], jobs: ["j-pin"] },
  { id: "list", title: "Pinned list in each chat", state: "done", after: ["pin"], jobs: ["j-list"] },
  { id: "sync", title: "Pins on every device", state: "planned", after: ["pin"], jobs: ["j-sync"] },
  { id: "groups", title: "Pins in group chats", state: "planned", after: ["list", "sync"] },
  { id: "badge", title: "A badge on pinned chats", state: "dropped", after: ["list"] },
  { id: "find", title: "Find a pinned message", state: "planned", after: ["groups"] },
  { id: "notify", title: "Pin from a notification", state: "later", after: ["pin"] },
  { id: "folders", title: "Pinned folders", state: "later" },
];

/** The job the gallery shows running. */
export const RUNNING_JOB = "j-sync";
