// What a conversation turn is doing while it runs, in a person's words,
// folded off its run's log for `conversation/get` (src/conversations.ts
// `readTurn`): its newest tool call (`step.start` of `tool:<name>`,
// src/agent-tools.ts `wrapToolsWithEmit`) or its reply as it begins (the
// first `reply.delta` of an answer, src/steps/core/agent.ts
// `createReplyTap`). A page's working card says it. Pure.
import type { RunEvent } from "./core.js";

/** The words, and when it started doing it. */
export interface TurnDoing {
  text: string;
  at: string;
}

/** Each tool a turn calls, by its tool name, in the words a person would
 *  use. A tool not here gives no line: the card keeps what it said. */
const WORDS: Record<string, string> = {
  web_search: "Searching the web",
  web_fetch: "Reading a web page",
  job_start: "Starting a job",
  job_continue: "Continuing a job",
  job_cancel: "Stopping a job",
  job_list: "Looking through jobs",
  job_get: "Checking on a job",
  job_read: "Checking on a job",
  package_search: "Searching the store",
  package_get: "Reading about a package",
  knowledge_edit_page: "Drafting a page change",
  knowledge_add_page: "Drafting a new page",
};

/** A workflow's name as words: `deploy-preview` → `Deploy preview`. */
const named = (workflow: string): string => {
  const words = workflow.replace(/[-_]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "";
};

/** What a call of `tool` with `input` is doing, or undefined for a tool with no words. */
export function toolWords(tool: string, input: unknown): string | undefined {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (tool === "strut_run_workflow") {
    const workflow = typeof i["workflow"] === "string" ? i["workflow"] : "";
    const peer = typeof i["peer"] === "string" ? i["peer"] : "";
    // Another server's assistant is asked, not run.
    if (workflow === "orchestrator") return peer ? `Asking @${peer}` : undefined;
    return workflow ? `Running ${named(workflow)}` : undefined;
  }
  const words = WORDS[tool];
  if (words && tool === "job_start" && typeof i["title"] === "string" && i["title"].trim()) return `${words}: ${i["title"].trim()}`;
  return words;
}

/** The newest thing the run's log says it is doing, or undefined before any. */
export function turnDoing(events: readonly RunEvent[]): TurnDoing | undefined {
  let doing: TurnDoing | undefined;
  for (const e of events) {
    if (e.type === "reply.delta") {
      if (doing?.text !== "Writing the reply") doing = { text: "Writing the reply", at: e.ts };
      continue;
    }
    if (e.type !== "step.start") continue;
    const stepType = String(e["stepType"] ?? "");
    if (!stepType.startsWith("tool:")) continue;
    const text = toolWords(stepType.slice("tool:".length), e["input"]);
    if (text) doing = { text, at: e.ts };
  }
  return doing;
}
