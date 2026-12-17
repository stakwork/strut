// What a settled run took — its timing, model, spend, tool calls and failed
// steps — read off its summary and log: the details line under a
// conversation turn (`conversation/get`, src/conversations.ts) and inside a
// job run's card (`job/get`, src/job-index.ts). Pure.
import type { RunEvent, RunSummary } from "./core.js";
import type { TokenUsage } from "./pricing.js";

/** What a settled run took, read off its summary and log: what a person
 *  sees behind a turn, or a job's run, when they ask for its details. */
export interface TurnDetails {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** The model and effort its agent ran on, as resolved at its start (a
   *  turn on the default model names the model it got). A turn a coding
   *  agent took over ACP names the model the agent said it ran on (the step's
   *  output `model.name`), else the agent, and no effort: strut's own
   *  `params.model` and `reasoning` never reach it. */
  model?: string;
  reasoning?: string;
  modelCalls?: number;
  tokens?: number;
  usage?: TokenUsage;
  /** Dollars. */
  cost?: number;
  /** Context window occupancy at the end of the agent's last model call. */
  context?: { used: number; limit: number };
  /** Number of context compactions performed during the run. */
  compactions?: number;
  /** Calls per tool its agents made (`tool:<type>` steps), by tool. */
  tools?: Record<string, number>;
  /** Steps that failed (`step.error`, once per step after its retries),
   *  tool calls and sub-agents included. Absent when none did. */
  errors?: number;
  /** Attempts a step made again after failing (`step.retry`). Absent
   *  when none did. */
  retries?: number;
}

/** A tool call's logged `output` or `input`: the JSON text the model was
 *  handed, an object only when a caller wrote one. */
export function objectOf(v: unknown): Record<string, unknown> | undefined {
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
}

/** A settled run's details (`TurnDetails`): its timing and spend from the
 *  summary, the model and effort from its first agent step's config — or,
 *  on a coding agent over ACP (its `agent`), the model its output names. */
export function turnDetails(summary: RunSummary, events: readonly RunEvent[]): TurnDetails {
  const start = events.find((e) => e.type === "step.start" && e.stepType === "agent");
  const agent = objectOf(start?.["input"]);
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const coding = text(agent?.["agent"]);
  const endOut = start ? objectOf(events.find((e) => e.type === "step.end" && e.path === start.path)?.["output"]) : undefined;
  const ran = coding ? objectOf(endOut?.["model"]) : undefined;
  const model = coding ? (text(ran?.["name"]) ?? coding) : text(agent?.["model"]);
  const reasoning = coding ? undefined : text(agent?.["reasoning"]);
  const rawCtx = objectOf(endOut?.["context"]);
  const context =
    rawCtx && typeof rawCtx["used"] === "number" && typeof rawCtx["limit"] === "number" && rawCtx["limit"] > 0
      ? { used: rawCtx["used"], limit: rawCtx["limit"] }
      : undefined;
  const compactions = events.filter((e) => e.type === "step.start" && e.stepType === "compaction").length;
  const tools: Record<string, number> = {};
  for (const [type, n] of Object.entries(summary.stepCounts ?? {})) {
    if (type.startsWith("tool:")) tools[type.slice(5)] = n.success + n.error;
  }
  let errors = 0;
  let retries = 0;
  for (const e of events) {
    if (e.type === "step.error") errors++;
    else if (e.type === "step.retry") retries++;
  }
  const spent = summary.totals;
  return {
    startedAt: summary.startedAt,
    finishedAt: summary.finishedAt,
    durationMs: summary.durationMs,
    ...(model ? { model } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(spent ? { modelCalls: spent.modelCalls, tokens: spent.usage.totalTokens, usage: spent.usage, cost: spent.cost } : {}),
    ...(context ? { context } : {}),
    ...(compactions ? { compactions } : {}),
    ...(Object.keys(tools).length ? { tools } : {}),
    ...(errors ? { errors } : {}),
    ...(retries ? { retries } : {}),
  };
}
