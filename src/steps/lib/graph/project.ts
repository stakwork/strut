import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { graphCtx, errText } from "./_shared.js";
import { bootEnv } from "../../../env.js";
import type { PeopleReader } from "../../../people.js";

export default defineStep({
  type: "graph/project",
  description:
    "Project this strut server's own run and chat history into the knowledge graph (StrutRun / StrutAgentSession / " +
    "StrutToolCall / StrutChat / StrutTurn nodes with EXECUTED, IN_RUN, IN_SESSION, SPAWNED, IN_CHAT edges — a builder " +
    "chat and an assistant conversation are both a StrutChat, its `kind` builder or assistant — plus " +
    "ACCESSED edges from each tool call to the graph nodes it reported touching, and a LAUNCHED edge from the Person " +
    "who launched a run themself), and recounts each workflow's runs " +
    "onto its StrutWorkflow (usage_count, usage_count_30d, success_count, error_count, last_run_at, last_run_status), " +
    "reading the raw logs under the server's data dir. Idempotent — re-run any time; settled runs are " +
    "skipped unless skipSettled is false. This is what makes 'which runs executed this version' and " +
    "'which chat launched this run' one-hop graph questions.",
  input: z.object({
    dataDir: z
      .string()
      .optional()
      .describe("Local data dir holding workflows/<name>/runs and chats/ (default: STRUT_WORKSPACE, else ./workspace)."),
    workflows: z
      .array(z.string())
      .optional()
      .describe("Workflows whose runs to project (default: every workflow on this server)."),
    limitPerWorkflow: z.number().int().positive().optional().describe("Newest N runs per workflow (default: all)."),
    skipSettled: z.boolean().optional().describe("Skip runs already in the graph with a terminal status (default true)."),
    chats: z.boolean().optional().describe("Also project chats + turns (default true)."),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    try {
      const b = await graphCtx(ctx as StepContext<StrutCapabilities>);
      const dataDir = cfg.dataDir ?? bootEnv()["STRUT_WORKSPACE"] ?? "./workspace";
      const [
        { FileRunStore },
        { FileChatStore },
        { FileWorkspaceStore },
        { GraphWorkspaceStore },
        { projectAll },
        { graphWorkspaceRequested },
        { createJobIndex },
        { conversationRecords },
        { proposalsCapability },
      ] = await Promise.all([
        import("../../../store.js"),
        import("../../../chat-store.js"),
        import("../../../workspace.js"),
        import("../../../graph/workspace-store.js"),
        import("../../../graph/projector.js"),
        import("../../../graph/wiring.js"),
        import("../../../job-index.js"),
        import("../../../conversations.js"),
        import("../../../proposals.js"),
      ]);
      const workflows =
        cfg.workflows ??
        (await (graphWorkspaceRequested() ? new GraphWorkspaceStore(b) : new FileWorkspaceStore(dataDir)).listWorkflows()).map((w) => w.name);
      const store = new FileRunStore(dataDir);
      const report = await projectAll(
        b,
        // The job index over the same data dir, for the `StrutJob` of every
        // run launched under a job (plans/job-index.md §6), the
        // conversation records, for the `StrutChat` of every turn of one,
        // and the proposal records, for each run's `StrutProposal`s.
        {
          store,
          chatStore: cfg.chats === false ? undefined : new FileChatStore(dataDir),
          workflows,
          jobs: createJobIndex({ dataDir, store }),
          conversations: conversationRecords(dataDir),
          proposals: proposalsCapability(dataDir),
          // People's names, for the `Person` who launched each run.
          people: (ctx?.services as { people?: PeopleReader } | undefined)?.people,
        },
        { limitPerWorkflow: cfg.limitPerWorkflow, skipSettled: cfg.skipSettled },
      );
      return { dataDir, workflows, ...report };
    } catch (e) {
      return errText("graph/project", e);
    }
  },
});
