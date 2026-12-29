import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStrut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { ORCHESTRATOR_WORKFLOW } from "./orchestrator-seed.js";
import type { Scope } from "./auth.js";
import type { RunEvent, RunSummary } from "./core.js";
import { askLineOf, cacheExpiresAt, cacheModeOf, createConversations, deliverableOf, isConversationFlow, isTimedCacheWarm, pullRequestsOf, titleOf, turnDetails, turnJobs, withJobs, type ConversationRecord } from "./conversations.js";
import { countReads } from "./test-util/count-reads.js";
import { encodeId, MemorySessionStore } from "./session-store.js";
import listStep from "./steps/lib/conversation/list.js";
import { createProposal, proposalsRoot } from "./proposals.js";
import { conversationsAsOf } from "./job-case.js";
import { jobRoot } from "./jobs.js";

describe("conversations: the pure parts", () => {
  it("titleOf: Hive's leading @<workspace> line left out, whitespace as one space, cut", () => {
    assert.equal(titleOf("@acme-web\nflights   to\nLisbon?"), "flights to Lisbon?");
    assert.equal(titleOf("@acme is great"), "@acme is great", "a mention in the text is the text");
    assert.equal(titleOf("x".repeat(200)).length, 80);
    assert.ok(titleOf("x".repeat(200)).endsWith("…"));
    assert.equal(titleOf(undefined), "");
  });

  it("isConversationFlow: a workflow with params.wake", () => {
    assert.equal(isConversationFlow({ params: { wake: "…" } }), true);
    assert.equal(isConversationFlow({ params: {} }), false);
    assert.equal(isConversationFlow(null), false);
  });

  it("turnJobs: the job/start and job/continue a turn's log shows, as a tool call or a step", () => {
    const ev = (e: Partial<RunEvent>) => ({ ts: "t", workflow: "orchestrator", runId: "r", ...e }) as RunEvent;
    const jobs = turnJobs([
      ev({ type: "step.start", path: "o/agent/001-job_start", input: JSON.stringify({ workflow: "builder", brief: "b" }) }),
      ev({ type: "step.end", path: "o/agent/001-job_start", stepType: "tool:job_start", output: JSON.stringify({ job: "j-1", runId: "11" }) }),
      ev({ type: "step.end", path: "o/agent/002-job_continue", stepType: "tool:job_continue", output: { job: "j-2", runId: "12" } }),
      ev({ type: "step.end", path: "o/start", stepType: "job/start", output: { job: "j-3", runId: "13" } }),
      ev({ type: "step.end", path: "o/agent/003-job_get", stepType: "tool:job_get", output: { job: "j-4", runId: "14" } }),
      // A continue returns the workflow the job's record runs it on.
      ev({ type: "step.end", path: "o/agent/004-job_continue", stepType: "tool:job_continue", output: JSON.stringify({ job: "j-1", runId: "15", callback: true, workflow: "builder" }) }),
    ]);
    assert.deepEqual(jobs, [
      { job: "j-1", runId: "11", workflow: "builder" },
      // Logged before job/continue returned it: the job's record has it.
      { job: "j-2", runId: "12" },
      { job: "j-3", runId: "13", workflow: "job" },
      { job: "j-1", runId: "15", workflow: "builder" },
    ]);
  });

  it("pullRequestsOf: a run output's pull_request artifacts with a link on any forge, each once", () => {
    assert.deepEqual(
      pullRequestsOf({
        artifacts: [
          { id: "pr", kind: "pull_request", title: "Fix login", url: "https://github.com/a/b/pull/5" },
          { id: "pr2", kind: "pull_request", title: "Again", url: "https://github.com/a/b/pull/5/files" },
          { id: "c", kind: "pull_request", content: '{"url":"https://github.com/a/c/pull/7","state":"merged"}' },
          { id: "x", kind: "pull_request", url: "https://example.com/pull/1" },
          { id: "m", kind: "markdown", url: "https://github.com/a/b/pull/9" },
          { id: "g", kind: "pull_request", url: "https://gitlab.com/g/app/-/merge_requests/3/diffs" },
        ],
      }),
      [
        { url: "https://github.com/a/b/pull/5", title: "Fix login", repo: "a/b", number: 5 },
        { url: "https://github.com/a/c/pull/7", repo: "a/c", number: 7, state: "merged" },
        { url: "https://gitlab.com/g/app/-/merge_requests/3", repo: "g/app", number: 3 },
      ],
    );
    assert.deepEqual(pullRequestsOf(undefined), []);
  });

  it("askLineOf & deliverableOf: one-line question summary and primary deliverable extraction", () => {
    assert.equal(askLineOf("  Keep   dark-only\nor ship both?  "), "Keep dark-only or ship both?");
    assert.equal(askLineOf("a".repeat(250), 40).length, 40);
    assert.ok(askLineOf("a".repeat(250), 40).endsWith("…"));

    const at = "2026-12-18T10:00:00.000Z";
    assert.deepEqual(
      deliverableOf(
        {
          artifacts: [
            { id: "pr", kind: "pull_request", title: "PR", url: "https://github.com/a/b/pull/5" },
            { id: "log", kind: "log", title: "Build log", path: "build.log" },
            { id: "shot", kind: "image", title: "Shot", path: "shots/001.png" },
            { id: "proto", kind: "html", label: "Prototype", title: "Jamie New Chat", path: "index.html", summary: "Interactive prototype" },
          ],
        },
        { runId: "r1", job: "j-1", at },
      ),
      {
        id: "proto",
        kind: "html",
        title: "Jamie New Chat",
        label: "Prototype",
        summary: "Interactive prototype",
        url: "/jobs/j-1/files/index.html",
        job: "j-1",
        path: "index.html",
        at,
      },
    );
    assert.equal(
      deliverableOf({ artifacts: [{ id: "bad", path: "../secret.txt" }, { id: "shot", path: "shots/001.png", title: "Preview" }] }, { runId: "r2", at })?.url,
      "/artifacts/r2/shots/001.png",
    );
    assert.deepEqual(
      deliverableOf({ artifacts: [{ id: "app", kind: "app", title: "Tracker", app: "acme/tracker", version: "v2", input: { tab: "open" } }] }, { runId: "r3", at }),
      { id: "app", kind: "app", title: "Tracker", app: { name: "acme/tracker", version: "v2", input: { tab: "open" } }, at },
    );
    assert.equal(deliverableOf({ artifacts: [{ id: "pr", kind: "pull_request", url: "https://github.com/a/b/pull/5" }] }, { runId: "r4", at }), undefined);
  });

  it("turnDetails: timing and spend from the summary, model and effort from the first agent, calls per tool", () => {
    const ev = (e: Partial<RunEvent>) => ({ ts: "t", workflow: "orchestrator", runId: "r", ...e }) as RunEvent;
    const summary = {
      runId: "r",
      workflow: "orchestrator",
      startedAt: "2026-12-04T19:16:28.710Z",
      finishedAt: "2026-12-04T19:16:37.702Z",
      durationMs: 8992,
      status: "success",
      input: {},
      stepCounts: {
        agent: { success: 2, error: 0, lastAt: "t" },
        "tool:job_start": { success: 1, error: 0, lastAt: "t" },
        "tool:graph_search": { success: 2, error: 1, lastAt: "t" },
      },
      totals: { modelCalls: 3, usage: { inputTokens: 4, cacheReadTokens: 30, cacheWriteTokens: 1, outputTokens: 9, totalTokens: 44 }, cost: 0.03 },
    } as RunSummary;
    const events = [
      ev({ type: "step.start", path: "o/rules", stepType: "context/concept", input: { model: "not-this" } }),
      ev({ type: "step.start", path: "o/turn", stepType: "agent", input: { model: "anthropic/claude-opus-5-5", reasoning: "medium" } }),
      ev({ type: "step.start", path: "o/turn/002-sub", stepType: "agent", input: { model: "haiku" } }),
    ];
    assert.deepEqual(turnDetails(summary, events), {
      startedAt: "2026-12-04T19:16:28.710Z",
      finishedAt: "2026-12-04T19:16:37.702Z",
      durationMs: 8992,
      model: "anthropic/claude-opus-5-5",
      reasoning: "medium",
      modelCalls: 3,
      tokens: 44,
      usage: { inputTokens: 4, cacheReadTokens: 30, cacheWriteTokens: 1, outputTokens: 9, totalTokens: 44 },
      cost: 0.03,
      tools: { job_start: 1, graph_search: 3 },
    });
    // A run that called no model and no tool: its timing alone.
    assert.deepEqual(turnDetails({ ...summary, stepCounts: {}, totals: undefined }, []), {
      startedAt: summary.startedAt,
      finishedAt: summary.finishedAt,
      durationMs: 8992,
    });
  });

  it("turnDetails: a turn a coding agent took names the model the agent said it ran on, else the agent — never strut's model or effort", () => {
    const ev = (e: Partial<RunEvent>) => ({ ts: "t", workflow: "orchestrator", runId: "r", ...e }) as RunEvent;
    const summary = { runId: "r", workflow: "orchestrator", startedAt: "s", finishedAt: "f", durationMs: 5, status: "success", input: {}, stepCounts: {} } as RunSummary;
    const start = ev({ type: "step.start", path: "o/turn", stepType: "agent", input: { agent: "claude", model: "claude-sonnet-5-5", reasoning: "medium" } });
    const end = (output: unknown) => ev({ type: "step.end", path: "o/turn", stepType: "agent", output });
    const sub = ev({ type: "step.end", path: "o/turn/001-x", stepType: "agent", output: { model: { id: "x", name: "Not this" } } });
    assert.deepEqual(turnDetails(summary, [start, sub, end({ text: "hi", model: { id: "default", name: "Opus 5.5" } })]), { startedAt: "s", finishedAt: "f", durationMs: 5, model: "Opus 5.5" });
    assert.equal(turnDetails(summary, [start, end(JSON.stringify({ text: "hi", model: { id: "sonnet", name: "Sonnet 5.5" } }))]).model, "Sonnet 5.5", "an output kept as JSON");
    assert.equal(turnDetails(summary, [start, end({ text: "hi" })]).model, "claude", "an agent that names no model");
    assert.equal(turnDetails(summary, [start]).model, "claude", "a turn that failed");
  });

  it("withJobs: each turn's jobs, a job seen again moved to the end", () => {
    assert.deepEqual(withJobs(["a", "b"], [[{ job: "c", runId: "1" }], [{ job: "a", runId: "2" }]]), ["b", "c", "a"]);
    assert.deepEqual(withJobs([], []), []);
  });

  it("the steps are refused to an app's page", async () => {
    await assert.rejects(
      () => listStep.run({}, { app: { name: "x", version: "v1" }, services: { conversations: {} } } as never),
      /not available to an app's page/,
    );
  });

  it("`everyone` is strut's own page shown to an admin, in its own call: never a member's, a model-written page, a run it launched or a workflow", async () => {
    const asked: unknown[] = [];
    const conversations = { list: async (_q: unknown, by: unknown) => (asked.push(by), { conversations: [] }) };
    const call = (ctx: Record<string, unknown>) => listStep.run({ everyone: true }, { services: { conversations }, actor: "root", ...ctx } as never);
    const jamie = { name: "strut/jamie", version: "v1", firstParty: true };
    for (const [ctx, why] of [
      [{ app: jamie, path: "__run_step__/s" }, "a member's page"],
      [{ app: { ...jamie, admin: true }, path: "orchestrator/agent" }, "a run the admin's page launched"],
      [{ path: "some-workflow/s" }, "a workflow"],
    ] as const) {
      await assert.rejects(() => call(ctx), /conversation\/list \{ everyone \} is an admin's/, why);
    }
    // A model-written page may list its viewer's own (plans/work-about-a-node.md), never everyone's.
    await assert.rejects(() => call({ app: { name: "plain", version: "v1", admin: true }, path: "__run_step__/s" }), /conversation\/list \{ everyone \} is an admin's/);
    const out = await call({ app: { ...jamie, admin: true }, path: "__run_step__/s" });
    assert.deepEqual([out, asked], [{ conversations: [], viewer: "root", admin: true }, [{ actor: "root", person: true, everyone: true }]]);
    asked.length = 0;
    const plain = await listStep.run({}, { services: { conversations }, actor: "root", app: jamie, path: "__run_step__/s" } as never);
    assert.deepEqual([plain, asked], [{ conversations: [], viewer: "root" }, [{ actor: "root", person: true }]], "a member's page: their own, and no `admin`");
  });

  it("`solo`: the list says when this strut is one person's (STRUT_SOLO, services.solo), and says nothing otherwise", async () => {
    const conversations = { list: async () => ({ conversations: [] }) };
    const jamie = { name: "strut/jamie", version: "v1", firstParty: true, admin: true };
    const list = (services: Record<string, unknown>) =>
      listStep.run({}, { services: { conversations, ...services }, actor: "root", app: jamie, path: "__run_step__/s" } as never);
    assert.deepEqual(await list({ solo: true }), { conversations: [], viewer: "root", admin: true, solo: true });
    assert.deepEqual(await list({}), { conversations: [], viewer: "root", admin: true });
  });
});

// A server holds 100k+ conversations after months: a call opens the records
// it returns, or those written since a mark, never every one on file.
describe("conversations: reads bounded by what is returned", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-conversations-reads-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const index = () =>
    createConversations({
      dataDir: dir,
      store: new MemoryRunStore(),
      sessions: { turns: async () => [], list: async () => [] } as never,
      getWorkflow: async () => ({ params: { wake: "w" } }) as never,
      running: () => false,
      liveState: () => undefined,
      artifactRefs: async () => undefined,
    });
  const sessions = () => join(dir, "conversations", "sessions");
  /** A record an older process wrote, last changed `daysAgo` days ago. */
  const older = async (id: string, daysAgo: number, extra: Partial<ConversationRecord> = {}) => {
    const at = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    const rec: ConversationRecord = { id, title: id, createdAt: at, updatedAt: at, rev: 1, viewers: ["alice"], turns: [{ runId: `r-${id}`, workflow: "orchestrator", at, by: "alice", status: "success" }], jobs: [], ...extra };
    await mkdir(sessions(), { recursive: true });
    await writeFile(join(sessions(), `${encodeId(id)}.json`), JSON.stringify(rec));
  };
  const turn = (c: ReturnType<typeof index>, id: string, actor = "alice") => c.launched(id, { runId: `r-${id}-${Math.random()}`, workflow: "orchestrator", actor, prompt: `about ${id}` });

  it("cacheExpiresAt, cacheModeOf, and isTimedCacheWarm reflect per-provider cache policy and legacy fallback", () => {
    const t0 = "2026-12-18T12:00:00.000Z";
    const t1 = "2026-12-18T12:20:00.000Z";
    const t2 = "2026-12-18T13:05:00.000Z";
    const hour = 3_600_000;
    const halfHour = 1_800_000;

    // Anchored to cacheAt when present (not updatedAt).
    const claude = { updatedAt: t2, cacheAt: t0, cacheTtlMs: hour, cacheModel: "anthropic/claude-sonnet-5-5" };
    assert.equal(cacheExpiresAt(claude), "2026-12-18T13:00:00.000Z");
    assert.equal(cacheModeOf(claude), "timed");
    assert.equal(isTimedCacheWarm(claude, "anthropic/claude-sonnet-5-5", Date.parse(t1)), true, "warm on same model");
    assert.equal(isTimedCacheWarm(claude, "anthropic/claude-opus-5-5", Date.parse(t1)), false, "switching Claude model starts cold");
    assert.equal(isTimedCacheWarm(claude, "google/gemini-4-neon", Date.parse(t1)), false, "switching to best-effort unlocks");
    assert.equal(isTimedCacheWarm(claude, "anthropic/claude-sonnet-5-5", Date.parse(t2)), false, "expired");

    // OpenAI GPT-5.6+ 30m timed cache.
    const luna = { updatedAt: t0, cacheAt: t0, cacheTtlMs: halfHour, cacheModel: "openai/gpt-5.6-luna" };
    assert.equal(cacheExpiresAt(luna), "2026-12-18T12:30:00.000Z");
    assert.equal(cacheModeOf(luna), "timed");
    assert.equal(isTimedCacheWarm(luna, "openai/gpt-5.6-luna", Date.parse(t1)), true);
    assert.equal(isTimedCacheWarm(luna, "openai/gpt-5.6-luna", Date.parse("2026-12-18T12:31:00.000Z")), false);

    // Best-effort (Google, xAI, OpenRouter, pre-5.6 OpenAI, Maple, Numes, Token Factory): implicit, no expiry, never locks.
    const neon = { updatedAt: t0, cacheAt: t0, cacheModel: "google/gemini-4-neon" };
    assert.equal(cacheExpiresAt(neon), undefined);
    assert.equal(cacheModeOf(neon), "implicit");
    assert.equal(isTimedCacheWarm(neon, "google/gemini-4-neon", Date.parse(t1)), false);

    // No-cache models (openrouter/anthropic/*, custom provider): no mode, no expiry, never locks.
    const orClaude = { updatedAt: t0, cacheAt: t0, cacheModel: "openrouter/anthropic/claude-sonnet-5-5" };
    assert.equal(cacheExpiresAt(orClaude), undefined);
    assert.equal(cacheModeOf(orClaude), undefined);
    assert.equal(isTimedCacheWarm(orClaude, "openrouter/anthropic/claude-sonnet-5-5", Date.parse(t1)), false);

    // Legacy record (cacheTtlMs without cacheAt or cacheModel): falls back to updatedAt, holds timed models until expiry, unlocks best-effort models.
    const legacy = { updatedAt: t0, cacheTtlMs: hour };
    assert.equal(cacheExpiresAt(legacy), "2026-12-18T13:00:00.000Z");
    assert.equal(cacheModeOf(legacy), "timed");
    assert.equal(isTimedCacheWarm(legacy, "anthropic/claude-sonnet-5-5", Date.parse(t1)), true);
    assert.equal(isTimedCacheWarm(legacy, "google/gemini-4-neon", Date.parse(t1)), false);
    assert.equal(isTimedCacheWarm(legacy, "anthropic/claude-sonnet-5-5", Date.parse(t2)), false);
  });

  it("effort lock & cache tracking match each provider: Anthropic 1h/5m, OpenAI 5.6+ 30m, best-effort, OpenRouter, custom, ACP, wakes, failures, forks, and legacy records", async () => {
    const sessionStore = new MemorySessionStore();
    const hour = 3_600_000;
    const halfHour = 1_800_000;
    const fiveMin = 300_000;
    const flows: Record<string, unknown> = {
      orchestrator: { params: { wake: "w" }, steps: [{ id: "turn", type: "agent", config: { cacheTtl: "1h" } }] },
      "short-chat": { params: { wake: "w" }, steps: [{ id: "turn", type: "agent", config: { cacheTtl: "5m" } }] },
    };
    const c = createConversations({
      dataDir: dir,
      store: new MemoryRunStore(),
      sessions: sessionStore,
      getWorkflow: async (name) => flows[name] as never,
      running: () => false,
      liveState: () => undefined,
      artifactRefs: async () => undefined,
    });
    const runTurn = async (
      id: string,
      opts: {
        model?: string;
        provider?: string;
        reasoning?: unknown;
        workflow?: string;
        wake?: boolean;
        agent?: string;
        fail?: boolean;
        scripted?: boolean;
        cacheAt?: string;
      },
    ) => {
      const workflow = opts.workflow ?? "orchestrator";
      const runId = `r-${Math.random().toString(36).slice(2)}`;
      const res = await c.launched(id, {
        runId,
        workflow,
        actor: "alice",
        prompt: "hi",
        reasoning: opts.reasoning,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.wake ? { wake: true } : {}),
        ...(opts.agent ? { agent: opts.agent } : {}),
      });
      if (!opts.fail) {
        const provider = opts.agent ? "acp" : (opts.provider ?? opts.model!.slice(0, opts.model!.indexOf("/")));
        await sessionStore.appendTurn(id, {
          system: "sys",
          messages: opts.agent ? [] : [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }],
          record: {
            workflow,
            runId,
            path: `${workflow}/turn`,
            actor: "alice",
            provider,
            model: opts.agent ?? opts.model!,
            routed: false,
            ...(opts.wake ? { wake: true as const } : {}),
            ...(opts.cacheAt ? { cacheAt: opts.cacheAt } : {}),
            ...(opts.scripted ? { scripted: true as const } : {}),
          },
        });
      }
      await c.ended(id, runId, opts.fail ? "error" : "success");
      return res;
    };

    // 1. Anthropic 1h: locked on same model while warm, unlocked on model switch, unlocked after expiry, never changed by wake.
    const tCall = new Date(Date.now() - 10_000).toISOString();
    assert.equal((await runTurn("alice/anth-1h", { model: "anthropic/claude-sonnet-5-5", reasoning: "high", cacheAt: tCall })).reasoning, "high");
    const rAnth = (await c.record("alice/anth-1h"))!;
    assert.equal(rAnth.cacheModel, "anthropic/claude-sonnet-5-5");
    assert.equal(rAnth.cacheAt, tCall);
    assert.equal(rAnth.cacheTtlMs, hour);
    const rowAnth = (await c.list({}, { actor: "alice" })).conversations.find((r) => r.id === "alice/anth-1h")!;
    assert.equal(rowAnth.cacheModel, "anthropic/claude-sonnet-5-5");
    assert.equal(rowAnth.cacheMode, "timed");
    assert.equal(rowAnth.cacheExpiresAt, new Date(Date.parse(tCall) + hour).toISOString());
    // Same model while warm → held at "high".
    assert.equal((await runTurn("alice/anth-1h", { model: "anthropic/claude-sonnet-5-5", reasoning: "low" })).reasoning, "high");
    // Failed turn does NOT advance cacheAt or overwrite cacheModel/cacheTtlMs.
    const beforeFail = (await c.record("alice/anth-1h"))!;
    await runTurn("alice/anth-1h", { model: "anthropic/claude-sonnet-5-5", reasoning: "low", fail: true });
    const afterFail = (await c.record("alice/anth-1h"))!;
    assert.equal(afterFail.cacheAt, beforeFail.cacheAt, "failed turn never advances cacheAt");
    assert.equal(afterFail.cacheModel, beforeFail.cacheModel);
    assert.equal(afterFail.cacheTtlMs, beforeFail.cacheTtlMs);
    // Switching to another Claude model unlocks effort immediately.
    assert.equal((await runTurn("alice/anth-1h", { model: "anthropic/claude-opus-5-5", reasoning: "low" })).reasoning, "low");
    assert.equal((await c.record("alice/anth-1h"))?.cacheModel, "anthropic/claude-opus-5-5");
    // Switching from Anthropic to Google unlocks effort AND clears cacheTtlMs.
    assert.equal((await runTurn("alice/anth-1h", { model: "google/gemini-4-neon", reasoning: "xhigh" })).reasoning, "xhigh");
    const afterGoogle = (await c.record("alice/anth-1h"))!;
    assert.equal(afterGoogle.cacheModel, "google/gemini-4-neon");
    assert.equal(afterGoogle.cacheTtlMs, undefined, "switching to best-effort clears cacheTtlMs");
    const rowGoogle = (await c.list({}, { actor: "alice" })).conversations.find((r) => r.id === "alice/anth-1h")!;
    assert.equal(rowGoogle.cacheMode, "implicit");
    assert.equal(rowGoogle.cacheExpiresAt, undefined);

    // 2. Anthropic 5m workflow uses 5m TTL.
    await runTurn("alice/anth-5m", { workflow: "short-chat", model: "anthropic/claude-haiku-4-5", reasoning: "medium" });
    assert.equal((await c.record("alice/anth-5m"))?.cacheTtlMs, fiveMin);

    // 3. OpenAI GPT-5.6+ gets its built-in 30m TTL (even on a 1h workflow), locks while warm, and unlocks on expiry.
    await runTurn("alice/oai-56", { model: "openai/gpt-5.6-luna", reasoning: "high" });
    assert.equal((await c.record("alice/oai-56"))?.cacheTtlMs, halfHour);
    assert.equal((await runTurn("alice/oai-56", { model: "openai/gpt-5.6-luna", reasoning: "low" })).reasoning, "high", "locked within 30m");
    // Expired 30m cache unlocks for person, stays held for wake.
    await older("alice/oai-exp", 0.03, { reasoning: "high", cacheModel: "openai/gpt-5.6-luna", cacheAt: new Date(Date.now() - halfHour - 60_000).toISOString(), cacheTtlMs: halfHour });
    assert.equal((await c.launched("alice/oai-exp", { runId: "r-w", workflow: "orchestrator", actor: "alice", prompt: "wake", wake: true, reasoning: "low", model: "openai/gpt-5.6-luna" })).reasoning, "high", "wake always keeps effort");
    assert.equal((await c.launched("alice/oai-exp", { runId: "r-p", workflow: "orchestrator", actor: "alice", prompt: "hi", reasoning: "low", model: "openai/gpt-5.6-luna" })).reasoning, "low", "expired 30m unlocks for person");

    // 4. Best-effort & no-cache models: no cacheTtlMs / cacheExpiresAt, effort editable, omitted effort preserves active effort.
    for (const [slug, model, expectedMode] of [
      ["g-neon", "google/gemini-4-neon", "implicit"],
      ["g-argon", "google/gemini-4-argon", "implicit"],
      ["g-carbon", "google/gemini-4-carbon", "implicit"],
      ["g-hydro", "google/gemini-4-hydrogen", "implicit"],
      ["oai-55", "openai/gpt-5.5", "implicit"],
      ["xai", "xai/grok-4.7", "implicit"],
      ["or-kimi", "openrouter/moonshotai/kimi-k3", "implicit"],
      ["or-oai", "openrouter/openai/gpt-5.6-luna", "implicit"],
      ["or-anth", "openrouter/anthropic/claude-sonnet-5-5", undefined],
      ["maple", "maple/gemma4-31b", "implicit"],
      ["numes", "numes/z-ai/glm-5.3", "implicit"],
      ["tf", "tokenfactory/glm-5.3", "implicit"],
      ["custom", "acme/llama-4", undefined],
    ] as const) {
      const id = `alice/${slug}`;
      assert.equal((await runTurn(id, { model, reasoning: "high" })).reasoning, "high", slug);
      const rec = (await c.record(id))!;
      assert.equal(rec.cacheTtlMs, undefined, `${slug}: no cacheTtlMs`);
      assert.equal(rec.cacheModel, model, `${slug}: cacheModel`);
      const row = (await c.list({}, { actor: "alice" })).conversations.find((r) => r.id === id)!;
      assert.equal(row.cacheExpiresAt, undefined, `${slug}: no cacheExpiresAt`);
      assert.equal(row.cacheMode, expectedMode, `${slug}: cacheMode`);
      // Omitting reasoning keeps the conversation's active effort.
      assert.equal((await runTurn(id, { model })).reasoning, "high", `${slug}: keeps effort when omitted`);
      // Changing effort is allowed immediately.
      assert.equal((await runTurn(id, { model, reasoning: "low" })).reasoning, "low", `${slug}: effort editable`);
      // Wake never changes effort.
      assert.equal((await runTurn(id, { model, reasoning: "xhigh", wake: true })).reasoning, "low", `${slug}: wake keeps effort`);
    }

    // 5. ACP coding agents: no cacheModel, cacheAt, cacheTtlMs, cacheExpiresAt, or cacheMode.
    await runTurn("alice/acp-1", { agent: "claude" });
    const acpRec = (await c.record("alice/acp-1"))!;
    assert.equal(acpRec.agent, "claude");
    assert.equal(acpRec.cacheModel, undefined);
    assert.equal(acpRec.cacheAt, undefined);
    assert.equal(acpRec.cacheTtlMs, undefined);
    const acpRow = (await c.list({}, { actor: "alice" })).conversations.find((r) => r.id === "alice/acp-1")!;
    assert.equal(acpRow.cacheExpiresAt, undefined);
    assert.equal(acpRow.cacheMode, undefined);

    // 6. Scripted turns (e.g. conversation/start) and failed turn 1 never warm the cache.
    await runTurn("alice/scripted", { model: "anthropic/claude-sonnet-5-5", scripted: true });
    assert.equal((await c.record("alice/scripted"))?.cacheAt, undefined);
    assert.equal((await c.record("alice/scripted"))?.cacheTtlMs, undefined);
    await runTurn("alice/fail1", { model: "anthropic/claude-sonnet-5-5", reasoning: "high", fail: true });
    assert.equal((await c.record("alice/fail1"))?.cacheAt, undefined);
    assert.equal((await runTurn("alice/fail1", { model: "anthropic/claude-sonnet-5-5", reasoning: "low" })).reasoning, "low", "failed first turn left effort unlocked");

    // 7. "none" is a launch's knob, never a conversation's; while cache is warm on same timed model, a later turn cannot replace it.
    assert.equal((await runTurn("alice/none-1", { model: "anthropic/claude-sonnet-5-5", reasoning: "none" })).reasoning, undefined);
    assert.equal((await runTurn("alice/none-1", { model: "anthropic/claude-sonnet-5-5", reasoning: "high" })).reasoning, undefined, "held while cache is warm");

    // 8. Legacy records without cacheAt / cacheModel: fall back to updatedAt, hold timed models while warm, unlock expired and best-effort models.
    const recentAt = new Date(Date.now() - 10 * 60_000).toISOString();
    await mkdir(sessions(), { recursive: true });
    await writeFile(
      join(sessions(), `${encodeId("alice/legacy-warm")}.json`),
      JSON.stringify({ id: "alice/legacy-warm", title: "legacy", createdAt: recentAt, updatedAt: recentAt, rev: 1, viewers: ["alice"], turns: [{ runId: "r0", workflow: "orchestrator", at: recentAt, by: "alice", status: "success" }], jobs: [], reasoning: "high", cacheTtlMs: hour }),
    );
    assert.equal((await c.launched("alice/legacy-warm", { runId: "r1", workflow: "orchestrator", actor: "alice", prompt: "hi", reasoning: "low", model: "anthropic/claude-sonnet-5-5" })).reasoning, "high", "legacy warm holds timed model");
    assert.equal((await c.launched("alice/legacy-warm", { runId: "r2", workflow: "orchestrator", actor: "alice", prompt: "hi", reasoning: "low", model: "google/gemini-4-neon" })).reasoning, "low", "legacy warm unlocks non-timed model");
    await older("alice/legacy-exp", 0.05, { reasoning: "high", cacheTtlMs: hour });
    assert.equal((await c.launched("alice/legacy-exp", { runId: "r1", workflow: "orchestrator", actor: "alice", prompt: "hi", reasoning: "low", model: "anthropic/claude-sonnet-5-5" })).reasoning, "low", "legacy expired unlocks");

    // 9. Fork preserves source's cacheAt, cacheModel, cacheTtlMs without resetting to now.
    const oldCacheAt = new Date(Date.now() - 20 * 60_000).toISOString();
    await runTurn("alice/fork-src", { model: "anthropic/claude-sonnet-5-5", reasoning: "high", cacheAt: oldCacheAt });
    const forked = await c.fork({ session: "alice/fork-src", id: "alice/fork-copy" }, { actor: "alice" });
    const forkedRec = (await c.record("alice/fork-copy"))!;
    assert.equal(forkedRec.cacheModel, "anthropic/claude-sonnet-5-5");
    assert.equal(forkedRec.cacheAt, oldCacheAt, "fork never resets cacheAt to now");
    assert.equal(forkedRec.cacheTtlMs, hour);
    assert.equal(forked.cacheExpiresAt, new Date(Date.parse(oldCacheAt) + hour).toISOString());
    assert.equal(forked.cacheModel, "anthropic/claude-sonnet-5-5");
    assert.equal(forked.cacheMode, "timed");

    // 10. Wake refreshes cacheAt when it commits a real model turn.
    const wakeAt = new Date(Date.now() - 1_000).toISOString();
    assert.equal((await runTurn("alice/fork-src", { model: "anthropic/claude-sonnet-5-5", reasoning: "low", wake: true, cacheAt: wakeAt })).reasoning, "high");
    assert.equal((await c.record("alice/fork-src"))?.cacheAt, wakeAt, "wake refreshes cacheAt");
  });

  it("a turn read between launched() and run.start keeps its prompt until the log flushes; wakes never leak prompts", async () => {
    const store = new MemoryRunStore();
    const live = new Set(["orchestrator/r-race", "orchestrator/r-wake"]);
    const c = createConversations({
      dataDir: dir,
      store,
      sessions: { turns: async () => [], list: async () => [] } as never,
      getWorkflow: async () => ({ params: { wake: "w" } }) as never,
      running: () => true,
      liveState: (workflow, runId) => (live.has(`${workflow}/${runId}`) ? "running" : undefined),
      artifactRefs: async () => undefined,
    });
    await c.launched("alice/race", { runId: "r-race", workflow: "orchestrator", actor: "alice", prompt: "ok think its live" });
    // Before run.start or summary is written: both polls see the launched prompt.
    const first = (await c.get({ session: "alice/race" }, { actor: "alice" }))!;
    assert.equal(first.turns[0]!.status, "running");
    assert.equal(first.turns[0]!.prompt, "ok think its live");
    const second = (await c.get({ session: "alice/race" }, { actor: "alice" }))!;
    assert.equal(second.turns[0]!.prompt, "ok think its live", "prompt stays available across polls until run.start flushes");
    // Once run.start lands on disk, the run log becomes the source of truth.
    const ev = (e: Partial<RunEvent>) => ({ ts: "2026-12-16T13:20:00.000Z", workflow: "orchestrator", runId: "r-race", ...e }) as RunEvent;
    store.events.set("orchestrator/r-race", [ev({ type: "run.start", input: { prompt: "persisted prompt" } })]);
    const flushed = (await c.get({ session: "alice/race" }, { actor: "alice" }))!;
    assert.equal(flushed.turns[0]!.prompt, "persisted prompt");
    // A wake turn read before run.start still reports wake: true and never a user prompt.
    await c.launched("alice/race", { runId: "r-wake", workflow: "orchestrator", actor: "alice", wake: true, prompt: "internal wake text" });
    const withWake = (await c.get({ session: "alice/race" }, { actor: "alice" }))!;
    assert.equal(withWake.turns[0]!.wake, true);
    assert.equal(withWake.turns[0]!.prompt, undefined);
  });

  it("a turn read between its log's end and its summary is read again: its details come with the summary", async () => {
    const store = new MemoryRunStore();
    const c = createConversations({
      dataDir: dir,
      store,
      sessions: { turns: async () => [], list: async () => [] } as never,
      getWorkflow: async () => ({ params: { wake: "w" } }) as never,
      running: () => false,
      liveState: () => undefined,
      artifactRefs: async () => undefined,
    });
    await c.launched("alice/d1", { runId: "r-d1", workflow: "orchestrator", actor: "alice", prompt: "hi" });
    const ev = (e: Partial<RunEvent>) => ({ ts: "2026-12-08T19:00:00.000Z", workflow: "orchestrator", runId: "r-d1", ...e }) as RunEvent;
    store.events.set("orchestrator/r-d1", [
      ev({ type: "run.start", input: { prompt: "hi" } }),
      ev({ type: "step.start", path: "o/turn", stepType: "agent", input: { agent: "claude" } }),
      ev({ type: "step.end", path: "o/turn", stepType: "agent", output: { text: "hello", model: { id: "haiku", name: "Haiku 5.5" } } }),
      ev({ type: "run.end", output: { text: "hello" } }),
    ]);
    const early = (await c.get({ session: "alice/d1" }, { actor: "alice" }))!;
    assert.equal(early.turns[0]!.status, "success", "ended, as its log says");
    assert.equal(early.turns[0]!.details, undefined, "no summary yet");
    await store.finalize("orchestrator", "r-d1", { runId: "r-d1", workflow: "orchestrator", startedAt: "s", finishedAt: "f", durationMs: 7, status: "success", input: {}, output: { text: "hello" } } as RunSummary);
    assert.equal((await c.get({ session: "alice/d1" }, { actor: "alice" }))!.turns[0]!.details?.model, "Haiku 5.5");
  });

  it("a turn carries the Concepts its run read or was given (runConcepts), off the log it is read from", async () => {
    const store = new MemoryRunStore();
    const c = createConversations({
      dataDir: dir,
      store,
      sessions: { turns: async () => [], list: async () => [] } as never,
      getWorkflow: async () => ({ params: { wake: "w" } }) as never,
      running: () => false,
      liveState: () => undefined,
      artifactRefs: async () => undefined,
    });
    await c.launched("alice/k1", { runId: "r-k1", workflow: "orchestrator", actor: "alice", prompt: "hi" });
    const ev = (ts: string, e: Partial<RunEvent>) => ({ ts, workflow: "orchestrator", runId: "r-k1", ...e }) as RunEvent;
    const concept = (ref_id: string, name: string) => ({ ref_id, node_type: "Concept", name });
    store.events.set("orchestrator/r-k1", [
      ev("t0", { type: "run.start", input: { prompt: "hi" } }),
      ev("t1", { type: "step.end", path: "o/rules", stepType: "context/concept", nodes: [concept("c-orch", "Orchestrator")] } as never),
      ev("t2", { type: "step.end", path: "o/turn/001-graph_graph_search", stepType: "tool:graph_graph_search", nodes: [concept("c-app", "App"), concept("c-email", "Email")] } as never),
      ev("t3", { type: "step.end", path: "o/turn/002-graph_graph_get", stepType: "tool:graph_graph_get", nodes: [concept("c-app", "App")] } as never),
      ev("t4", { type: "run.end", output: { text: "hello" } }),
    ]);
    const turn = (await c.get({ session: "alice/k1" }, { actor: "alice" }))!.turns[0]!;
    assert.deepEqual(turn.concepts, [
      { ref_id: "c-orch", name: "Orchestrator", uses: ["injected"], at: "t1" },
      { ref_id: "c-app", name: "App", uses: ["opened", "searched"], at: "t3" },
    ]);
  });

  it("a turn in flight carries its newest tool call, in a person's words (`doing`); a settled one carries none", async () => {
    const store = new MemoryRunStore();
    const c = createConversations({
      dataDir: dir,
      store,
      sessions: { turns: async () => [], list: async () => [] } as never,
      getWorkflow: async () => ({ params: { wake: "w" } }) as never,
      running: () => true,
      liveState: () => "running",
      artifactRefs: async () => undefined,
    });
    await c.launched("alice/w1", { runId: "r-w1", workflow: "orchestrator", actor: "alice", prompt: "ship it" });
    const ev = (ts: string, e: Partial<RunEvent>) => ({ ts, workflow: "orchestrator", runId: "r-w1", ...e }) as RunEvent;
    const log: RunEvent[] = [
      ev("2026-12-28T10:00:00.000Z", { type: "run.start", input: { prompt: "ship it" } }),
      ev("2026-12-28T10:00:01.000Z", { type: "step.start", path: "o/turn", stepType: "agent" }),
      ev("2026-12-28T10:00:02.000Z", { type: "step.start", path: "o/turn/001-strut_run_workflow", stepType: "tool:strut_run_workflow", input: { peer: "acme", workflow: "deploy-preview", input: {} } }),
      ev("2026-12-28T10:00:05.000Z", { type: "step.end", path: "o/turn/001-strut_run_workflow", stepType: "tool:strut_run_workflow", output: "{}" }),
      // A tool with no words leaves the line as it was.
      ev("2026-12-28T10:00:06.000Z", { type: "step.start", path: "o/turn/002-strut_list_peers", stepType: "tool:strut_list_peers", input: {} }),
    ];
    store.events.set("orchestrator/r-w1", log);
    const read = async () => (await c.get({ session: "alice/w1" }, { actor: "alice" }))!.turns[0]!;
    assert.deepEqual((await read()).doing, { text: "Running Deploy preview", at: "2026-12-28T10:00:02.000Z" });
    log.push(ev("2026-12-28T10:00:07.000Z", { type: "reply.delta", path: "o/turn", call: "toolu_1", text: "" } as never));
    assert.deepEqual((await read()).doing, { text: "Writing the reply", at: "2026-12-28T10:00:07.000Z" }, "the reply as it begins");
    log.push(ev("2026-12-28T10:00:08.000Z", { type: "run.end", output: { text: "Done." } }));
    assert.equal((await read()).doing, undefined, "ended: nothing to say it is doing");
  });

  it("a conversation's coding agent is its first turn's, never a later one's", async () => {
    const c = index();
    const launch = async (id: string, agent: unknown) => (await c.launched(id, { runId: `r-${Math.random()}`, workflow: "orchestrator", actor: "alice", prompt: "hi", agent })).agent;
    assert.equal(await launch("alice/a1", "claude"), "claude");
    assert.equal(await launch("alice/a1", "codex"), "claude", "a later turn's pick is not the conversation's");
    assert.equal(await launch("alice/a1", undefined), "claude", "nor is a turn that names none");
    assert.equal((await c.record("alice/a1"))?.agent, "claude");
    assert.equal(await launch("alice/a2", undefined), undefined, "a first turn on strut's own agent fixes none");
    assert.equal(await launch("alice/a2", "claude"), undefined, "chosen by the first turn alone");
    assert.equal(await launch("alice/a3", "  "), undefined, "a blank agent is none");
    const row = (await c.list({}, { actor: "alice" })).conversations.find((r) => r.id === "alice/a1");
    assert.equal(row?.agent, "claude", "the list row says it");
  });

  it("changed(since) opens the records written since, off the day logs; the log of older records is filled once", async () => {
    for (let i = 0; i < 30; i++) await older(`old-${i}`, 10 + (i % 5));
    const c = index();
    const before = new Date(Date.now() - 1000).toISOString();
    // The first read fills the day logs from the records on file, once.
    assert.deepEqual((await c.changed(before)).map((e) => e.id), []);
    await turn(c, "old-3");
    await turn(c, "new-1");

    const { value, reads } = await countReads(dir, () => c.changed(before));
    assert.deepEqual(value.map((e) => e.id).sort(), ["new-1", "old-3"]);
    assert.equal(reads.filter((f) => f.startsWith(sessions())).length, 2, `opened ${reads.length} files: ${reads.join(", ")}`);
    assert.equal(reads.filter((f) => f.endsWith(".log")).length, 1, "today's log alone");
    // Older windows come off the logs the fill wrote, each record in its day's.
    assert.equal((await c.changed(new Date(Date.now() - 12.5 * 86_400_000).toISOString())).length, 2 + 18);
    // No mark: every one on file.
    assert.equal((await c.changed()).length, 31);
  });

  it("as of a time: none begun then or later, no turn begun then or later, and a row says what it said before them", async () => {
    const day = (n: number) => `2026-01-${String(n).padStart(2, "0")}T00:00:00.000Z`;
    const cut = day(10);
    const at = (runId: string, n: number, by = "alice") => ({ runId, workflow: "orchestrator", at: day(n), by, status: "success" as const });
    const rec = (id: string, made: number, last: number, turns: ReturnType<typeof at>[], extra: Partial<ConversationRecord> = {}) =>
      older(id, 0, { createdAt: day(made), updatedAt: day(last), turns, ...extra });
    await mkdir(join(dir, "jobs"), { recursive: true });
    for (const [job, n] of [["then", 3], ["since", 12]] as const) await writeFile(`${jobRoot(dir, job)}.json`, JSON.stringify({ name: job, createdAt: day(n), usedAt: day(n), ttlDays: 14, repos: {} }));
    await rec("before", 1, 2, [at("r1", 1)]);
    await rec("both", 3, 12, [at("r2", 3), at("r3", 10), at("r4", 12, "bo")], {
      jobs: ["then", "since"], cacheModel: "anthropic/x", asking: { text: "Which?", at: day(12) }, lastUserAt: day(12),
      deliverable: { id: "d", kind: "html", title: "D", at: day(11) } as never,
    });
    await rec("later", 11, 11, [at("r5", 11)]);
    // One asked for before the cut whose first turn on file came after it.
    await rec("no-turn-then", 9, 12, [at("r6", 12)]);
    // Her list: a row each, as the records' last write left them.
    const rows = Object.fromEntries(([["before", 1, 2], ["both", 3, 12], ["later", 11, 11], ["no-turn-then", 9, 12]] as const).map(([id, made, last]) => [id, { id, title: id, createdAt: day(made), updatedAt: day(last), turns: 9, jobs: [], seenAt: day(13) }]));
    await mkdir(join(dir, "conversations", "viewers"), { recursive: true });
    await writeFile(join(dir, "conversations", "viewers", "alice.json"), JSON.stringify({ conversations: rows }));
    const c = index();
    const by = { actor: "alice" };

    assert.deepEqual((await c.list({}, by)).conversations.map((x) => x.id), ["no-turn-then", "both", "later", "before"], "with no time, as they are");
    const was = (await c.list({ asOf: cut }, by)).conversations;
    assert.deepEqual(was.map((x) => [x.id, x.turns, x.updatedAt]), [["both", 1, day(3)], ["before", 1, day(2)]]);
    assert.deepEqual((was[0]!.jobs ?? []).map((j) => j.job), ["then"]);
    assert.deepEqual([was[0]!.asking, was[0]!.deliverable, was[0]!.cacheModel], [undefined, undefined, undefined]);
    assert.deepEqual((await c.list({ asOf: cut, limit: 1 }, by)).conversations.map((x) => x.id), ["both"], "a full page of then, not of now less what came since");

    const view = (await c.get({ session: "both", asOf: cut, wait: 5_000 }, by))!;
    assert.deepEqual([view.turns.map((t) => t.runId), view.participants, view.conversation.turns], [["r2"], ["alice"], 1]);
    for (const id of ["later", "no-turn-then", "nowhere"]) assert.equal(await c.get({ session: id, asOf: cut }, by), null, id);
    assert.equal((await c.get({ session: "both" }, by))!.turns.length, 3);

    assert.deepEqual((await c.changed(day(2), cut)).map((x) => [x.id, x.turns]).sort(), [["before", 1], ["both", 1]]);

    // What a run with the cut is handed.
    const held = conversationsAsOf(c, cut);
    assert.deepEqual((await held.list({}, by)).conversations.map((x) => x.id), ["both", "before"]);
    assert.equal(await held.get({ session: "later" }, by), null);
    assert.deepEqual((await held.changed()).map((x) => x.id).sort(), ["before", "both"]);
    await assert.rejects(held.update({ session: "both", title: "x" } as never, by), /changes no conversation/);
    await assert.rejects(held.fork({ session: "both" }, by), /changes no conversation/);
    await assert.rejects(held.link({ session: "both" } as never, {} as never), /changes no conversation/);
    assert.equal(held.start, undefined, "none where the bag has none");
  });

  it("a list reads the viewer's file and one file of the shared ones, never their records", async () => {
    const c = index();
    for (let i = 0; i < 20; i++) {
      await turn(c, `alice/${i}`);
      await c.update({ session: `alice/${i}`, shared: true }, { actor: "alice" });
    }
    const { value, reads } = await countReads(dir, () => c.list({ limit: 5 }, { actor: "carol" }));
    assert.deepEqual([value.conversations.length, value.conversations.every((r) => r.team), !!value.next], [5, true, true]);
    assert.equal(reads.filter((f) => f.startsWith(sessions())).length, 0, `opened ${reads.join(", ")}`);
    // Unshared: out of the list of whoever never opened it; a turn in a shared one moves its row.
    await c.update({ session: "alice/0", shared: false }, { actor: "alice" });
    await turn(c, "alice/1", "bob");
    const rows = (await c.list({ limit: 50 }, { actor: "carol" })).conversations;
    assert.deepEqual([rows.length, rows[0]!.id, rows[0]!.turns], [19, "alice/1", 2]);
  });

  it("an admin's Everyone: every conversation once, off the people's lists, never the records; a host's marked; read without a trace", async () => {
    const c = index();
    await turn(c, "alice/1");
    await turn(c, "alice/1", "bob");
    await turn(c, "bob/2", "bob");
    await turn(c, "host/sphinx/0123456789ab", "carol");
    await c.update({ session: "alice/1", archived: true }, { actor: "alice" });
    // A row from before `startedBy` was kept: whose id it is under.
    await older("dave/3", 3, { viewers: ["dave"], turns: [{ runId: "r-old", workflow: "orchestrator", at: new Date(Date.now() - 3 * 86_400_000).toISOString(), status: "success" }] });
    const daveAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
    await writeFile(join(dir, "conversations", "viewers", "dave.json"), JSON.stringify({ conversations: { "dave/3": { id: "dave/3", title: "old one", createdAt: daveAt, updatedAt: daveAt, turns: 1, jobs: [] } } }));

    const everyone = { actor: "root", everyone: true as const };
    const { value, reads } = await countReads(dir, () => c.list({}, everyone));
    assert.deepEqual(
      value.conversations.map((r) => [r.id, r.startedBy, r.host, r.unread, r.archived]),
      [
        ["host/sphinx/0123456789ab", "carol", "sphinx", false, undefined],
        ["bob/2", "bob", undefined, false, undefined],
        ["alice/1", "alice", undefined, false, undefined],
        ["dave/3", "dave", undefined, false, undefined],
      ],
      "each once, archived by its person or not, never unread",
    );
    assert.equal(reads.filter((f) => f.startsWith(sessions())).length, 0, `opened ${reads.join(", ")}`);
    assert.deepEqual((await c.list({ q: "carol" }, everyone)).conversations.map((r) => r.id), ["host/sphinx/0123456789ab"], "the words name who started it");
    assert.deepEqual((await c.list({ q: "dave old" }, everyone)).conversations.map((r) => r.id), ["dave/3"], "with the title's");
    const first = await c.list({ limit: 2 }, everyone);
    assert.deepEqual((await c.list({ limit: 2, before: first.next! }, everyone)).conversations.map((r) => r.id), ["alice/1", "dave/3"]);
    assert.deepEqual((await c.list({}, { actor: "root" })).conversations, [], "the admin's own list has none of them");

    // Read: never made theirs, nobody's seen moved.
    const viewersFile = (who: string) => readFile(join(dir, "conversations", "viewers", `${who}.json`), "utf-8").catch(() => null);
    const [alice, bob] = [await viewersFile("alice"), await viewersFile("bob")];
    const rev = (await c.record("bob/2"))!.rev;
    const view = await c.get({ session: "bob/2" }, everyone);
    assert.deepEqual([view?.conversation.unread, view?.participants], [false, ["bob"]]);
    assert.equal(await c.get({ session: "bob/2" }, { actor: "root" }), null, "without `everyone` it is still not theirs");
    assert.deepEqual([(await c.record("bob/2"))!.viewers, (await c.record("bob/2"))!.rev], [["bob"], rev]);
    assert.deepEqual([await viewersFile("alice"), await viewersFile("bob"), await viewersFile("root")], [alice, bob, null]);
    await assert.rejects(() => c.update({ session: "bob/2", seen: true }, everyone), /changes none/);
  });

  it("a shared.json from before the rows (ids alone) still lists them, and is rewritten as rows at its next write", async () => {
    await older("alice/a", 1, { shared: true });
    await older("alice/b", 2, { shared: true });
    await writeFile(join(dir, "conversations", "shared.json"), JSON.stringify({ ids: ["alice/a", "alice/b"] }));
    const c = index();
    assert.deepEqual((await c.list({}, { actor: "carol" })).conversations.map((r) => r.id), ["alice/a", "alice/b"]);
    await turn(c, "alice/b");
    const file = JSON.parse(await readFile(join(dir, "conversations", "shared.json"), "utf-8"));
    assert.deepEqual([file.ids, Object.keys(file.conversations).sort()], [undefined, ["alice/a", "alice/b"]]);
  });

  it("list carries turn-level and job-level asking & deliverable summaries without opening records, and clears asking on the person's next turn", async () => {
    const store = new MemoryRunStore();
    const c = createConversations({
      dataDir: dir,
      store,
      sessions: { turns: async () => [], list: async () => [] } as never,
      getWorkflow: async () => ({ params: { wake: "w" } }) as never,
      running: () => false,
      liveState: () => undefined,
      artifactRefs: async () => undefined,
    });
    const ev = (runId: string, e: Partial<RunEvent>) => ({ ts: "2026-12-18T10:00:00.000Z", workflow: "orchestrator", runId, ...e }) as RunEvent;

    // 1. Direct orchestrator ask + deliverable on ended()
    await c.launched("alice/q1", { runId: "r-q1", workflow: "orchestrator", actor: "alice", prompt: "Build prototype" });
    store.events.set("orchestrator/r-q1", [
      ev("r-q1", { type: "run.start", input: { prompt: "Build prototype" } }),
      ev("r-q1", {
        type: "run.end",
        output: {
          text: "Ready.",
          ask: "Keep dark-only or ship both?",
          artifacts: [{ id: "p1", kind: "html", title: "Prototype", path: "index.html" }],
        },
      }),
    ]);
    await c.ended("alice/q1", "r-q1", "success");

    const { value: listed1, reads } = await countReads(dir, () => c.list({}, { actor: "alice" }));
    assert.equal(reads.filter((f) => f.startsWith(sessions())).length, 0, "list never opens session records");
    assert.equal(listed1.conversations[0]?.asking?.text, "Keep dark-only or ship both?");
    assert.equal(listed1.conversations[0]?.deliverable?.title, "Prototype");
    assert.equal(listed1.conversations[0]?.deliverable?.url, "/artifacts/r-q1/index.html");

    // 2. Person replies -> asking clears immediately
    await c.launched("alice/q1", { runId: "r-q2", workflow: "orchestrator", actor: "alice", prompt: "Ship both" });
    const listed2 = await c.list({}, { actor: "alice" });
    assert.equal(listed2.conversations[0]?.asking, undefined);

    // 3. Job stopped on an ask + delivered a prototype
    await c.launched("alice/j1", { runId: "r-o1", workflow: "orchestrator", actor: "alice", prompt: "Start job" });
    store.events.set("orchestrator/r-o1", [
      ev("r-o1", { type: "step.end", path: "o/agent/001-job_start", stepType: "tool:job_start", output: { job: "job-ask", runId: "rj-1", workflow: "job" } }),
      ev("r-o1", { type: "run.end", output: { text: "Started." } }),
    ]);
    await c.ended("alice/j1", "r-o1", "success");
    const jobAt = new Date(Date.now() + 5_000).toISOString();
    await mkdir(join(dir, "jobs"), { recursive: true });
    await writeFile(
      join(dir, "jobs", "job-ask.json"),
      JSON.stringify({ name: "job-ask", title: "Design pass", usedAt: jobAt, repos: {}, runs: [{ runId: "rj-1", workflow: "job", at: jobAt }] }),
    );
    await store.finalize("job", "rj-1", {
      runId: "rj-1",
      workflow: "job",
      startedAt: jobAt,
      finishedAt: jobAt,
      durationMs: 100,
      status: "success",
      input: {},
      output: {
        text: "Done.",
        ask: { message: "Include light theme too?" },
        artifacts: [{ id: "mock", kind: "html", title: "Mockup", path: "index.html" }],
      },
      stepCounts: {},
    });
    const listed3 = await c.list({}, { actor: "alice" });
    const row = listed3.conversations.find((r) => r.id === "alice/j1")!;
    assert.equal(row.asking?.text, "Include light theme too?");
    assert.equal(row.asking?.job, "job-ask");
    assert.equal(row.asking?.jobTitle, "Design pass");
    assert.equal(row.deliverable?.title, "Mockup");
    assert.equal(row.deliverable?.url, "/jobs/job-ask/files/index.html");
  });

  it("surfaces unknownTerms on human turns, filters code/URLs and live Lingo vocabulary (even after settled caching), and omits on wakes", async () => {
    const store = new MemoryRunStore();
    const known = new Set<string>(["Stadeum"]);
    const c = createConversations({
      dataDir: dir,
      store,
      sessions: { turns: async () => [], list: async () => [] } as never,
      getWorkflow: async () => ({ params: { wake: "w" } }) as never,
      running: () => false,
      liveState: () => undefined,
      artifactRefs: async () => undefined,
      lingoWords: async () => [...known],
    });
    const ev = (runId: string, e: Partial<RunEvent>) => ({ ts: "2026-12-29T10:00:00.000Z", workflow: "orchestrator", runId, ...e }) as RunEvent;

    // Human turn with unknownTerms containing a real unknown word, a known Lingo term,
    // an inline-code word, and a URL word.
    const prompt = "Check Zorbex and Stadeum, plus `blarg` at https://qux.example.com/flim.";
    await c.launched("alice/lingo1", { runId: "r-l1", workflow: "orchestrator", actor: "alice", prompt });
    const output = {
      text: "Checked.",
      unknownTerms: [
        { word: "Zorbex", suggestion: "Deployment service" },
        { word: "stadeum", suggestion: "Already known" },
        { word: "blarg", suggestion: "In inline code" },
        { word: "qux", suggestion: "In URL" },
      ],
    };
    store.events.set("orchestrator/r-l1", [
      ev("r-l1", { type: "run.start", input: { prompt } }),
      ev("r-l1", { type: "run.end", output }),
    ]);
    await store.finalize("orchestrator", "r-l1", {
      runId: "r-l1",
      workflow: "orchestrator",
      startedAt: "2026-12-29T10:00:00.000Z",
      finishedAt: "2026-12-29T10:00:01.000Z",
      durationMs: 1000,
      status: "success",
      input: { prompt },
      output,
      stepCounts: {},
    });
    await c.ended("alice/lingo1", "r-l1", "success");

    // Wake turn should never surface unknownTerms even if output has them.
    await c.launched("alice/lingo1", { runId: "r-w1", workflow: "orchestrator", actor: "alice", wake: true });
    const wakeOutput = { text: "Job done.", unknownTerms: [{ word: "Zorbex" }] };
    store.events.set("orchestrator/r-w1", [
      ev("r-w1", { type: "run.start", input: { prompt: "Wake Zorbex" }, wake: { runId: "rj-1", job: "j-1" } }),
      ev("r-w1", { type: "run.end", output: wakeOutput }),
    ]);
    await store.finalize("orchestrator", "r-w1", {
      runId: "r-w1",
      workflow: "orchestrator",
      startedAt: "2026-12-29T10:01:00.000Z",
      finishedAt: "2026-12-29T10:01:01.000Z",
      durationMs: 1000,
      status: "success",
      input: { prompt: "Wake Zorbex" },
      output: wakeOutput,
      stepCounts: {},
    });
    await c.ended("alice/lingo1", "r-w1", "success");

    const view1 = await c.get({ session: "alice/lingo1" }, { actor: "alice" });
    assert.ok(view1);
    const wakeTurn = view1.turns[0]!;
    const humanTurn = view1.turns[1]!;
    assert.equal(wakeTurn.unknownTerms, undefined, "wake turn omits unknownTerms");
    assert.deepEqual(humanTurn.unknownTerms, [{ word: "Zorbex", suggestion: "Deployment service" }]);

    // After saving Zorbex to the live Lingo vocabulary, re-reading the settled
    // turn immediately filters Zorbex out (no stale cache).
    known.add("Zorbex");
    const view2 = await c.get({ session: "alice/lingo1" }, { actor: "alice" });
    assert.equal(view2?.turns[1]?.unknownTerms, undefined);
  });
});

describe("conversations through a whole strut", () => {
  let dir = "";
  const servers: http.Server[] = [];
  let saved: Record<string, string | undefined> = {};
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "STRUT_API_KEY", "STRUT_HOST_KEYS", "AI_SDK_LOG_WARNINGS"];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-conversations-"));
    saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["AI_SDK_LOG_WARNINGS"] = "false";
    delete process.env["STRUT_API_KEY"];
    delete process.env["STRUT_HOST_KEYS"];
  });
  afterEach(async () => {
    for (const s of servers.splice(0)) s.close();
    // A run that outlived its test may still be writing into it.
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  const sse = (o: unknown) => `event: ${(o as { type: string }).type}\ndata: ${JSON.stringify(o)}\n\n`;
  const answer = (input: unknown) =>
    sse({
      type: "message_start",
      message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } },
    }) +
    sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "final_answer", input: {} } }) +
    sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
    sse({ type: "content_block_stop", index: 0 }) +
    sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } }) +
    sse({ type: "message_stop" });
  const until = async <T>(find: () => T | undefined | Promise<T | undefined>, what = "it"): Promise<T> => {
    for (let i = 0; i < 1500; i++) {
      const v = await find();
      if (v !== undefined) return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`${what} never happened`);
  };
  const lastUser = (body: any) => JSON.stringify(body.messages.filter((m: any) => m.role === "user").at(-1));

  /** A strut with the seeded orchestrator, a stand-in `job` and a stand-in
   *  model: a wake turn says "Summary."; a person's turn says `reply(body)`
   *  or "Hello."; a prompt with "boom" gets no answer (the turn fails). */
  const boot = async (o: { reply?: (body: any) => unknown; hold?: () => Promise<void> } = {}) => {
    const requests: any[] = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", async () => {
        const body = JSON.parse(raw);
        requests.push(body);
        const user = lastUser(body);
        if (user.includes("<<<job reply")) return res.writeHead(200, { "content-type": "text/event-stream" }).end(answer({ text: "Summary.", artifacts: [] }));
        if (user.includes("boom")) return res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: "down" } }));
        await o.hold?.();
        res.writeHead(200, { "content-type": "text/event-stream" }).end(answer(o.reply?.(body) ?? { text: "Hello.", artifacts: [] }));
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as any).port}`;
    const strut = await createStrut({
      workspace: new WorkspaceManager(dir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false,
      builder: false,
      autoResume: false,
      orchestrator: {},
      resolveActor: (c) => c.req.header("x-test-actor"),
      resolveScope: (c) => c.req.header("x-test-scope") as Scope | undefined,
    });
    await strut.workspace.publishWorkflow("job", "v1", {
      steps: [{ id: "result", type: "pack", config: { text: "{{ input.prompt }}: found 3", artifacts: [] } }],
    });
    const as = (actor: string, scope?: Scope) => ({ "x-test-actor": actor, ...(scope ? { "x-test-scope": scope } : {}) });
    const req = async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
      const res = await strut.app.request(path, {
        method: init.method ?? "GET",
        headers: { "content-type": "application/json", ...(init.headers ?? {}) },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      return { status: res.status, body: (await res.json()) as any };
    };
    const idle = () =>
      until(async () => {
        const active = (await (await strut.app.request("/runs/active")).json()) as unknown[];
        return active.length ? undefined : true;
      }, "idle");
    /** A person's turn on `session`; waits until every run is done. */
    const say = async (actor: string, session: string, prompt: string, extra: Record<string, unknown> = {}) => {
      const r = await req(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, { method: "POST", body: { input: { prompt, session }, ...extra }, headers: as(actor) });
      assert.equal(r.status, 202, JSON.stringify(r.body));
      await idle();
      return r.body.runId as string;
    };
    const list = (actor: string, query = "", scope?: Scope) => req(`/conversations${query}`, { headers: as(actor, scope) });
    const get = (actor: string, id: string, query = "", scope?: Scope) => req(`/conversations/item?id=${encodeURIComponent(id)}${query}`, { headers: as(actor, scope) });
    const update = (actor: string, body: Record<string, unknown>, scope?: Scope) => req("/conversations/update", { method: "POST", body, headers: as(actor, scope) });
    return { strut, requests, req, say, list, get, update, idle, as };
  };

  it("a shared conversation is listed for each participant; each turn is read from its run, newest first", async () => {
    const { say, list, get } = await boot();
    const first = await say("alice", "c-1", "@acme-web\nflights to Lisbon?");
    const second = await say("bob", "c-1", "and hotels?");

    for (const actor of ["alice", "bob"]) {
      const { body } = await list(actor);
      assert.deepEqual(body.conversations.map((c: any) => [c.id, c.title, c.turns, c.status]), [["c-1", "flights to Lisbon?", 2, "success"]], actor);
    }
    const { body: view } = await get("alice", "c-1");
    assert.deepEqual(view.participants, ["alice", "bob"]);
    assert.deepEqual(
      view.turns.map((t: any) => [t.turn, t.runId, t.by, t.status, t.prompt, t.text]),
      [
        [1, second, "bob", "success", "and hotels?", "Hello."],
        [0, first, "alice", "success", "@acme-web\nflights to Lisbon?", "Hello."],
      ],
    );
    // Each settled turn carries what its run took.
    const details = view.turns[0].details;
    assert.equal(details.model, "claude-sonnet-5-5");
    assert.equal(details.reasoning, "medium");
    assert.equal(details.modelCalls, 1);
    assert.ok(details.tokens > 0 && details.durationMs >= 0 && details.startedAt && details.finishedAt, JSON.stringify(details));
    assert.equal((await list("carol")).body.conversations.length, 0, "not carol's");
    assert.equal((await get("carol", "c-1")).status, 404);
  });

  it("a share puts it in everyone's list until they open it, which makes it theirs; their turn makes them a participant", async () => {
    const { say, list, get, update } = await boot();
    await say("alice", "c-1", "plan the offsite");
    assert.equal((await get("carol", "c-1")).status, 404);
    assert.equal((await update("carol", { session: "c-1", shared: true })).status, 404, "only who may read it shares it");

    const shared = await update("alice", { session: "c-1", shared: true });
    assert.equal(shared.status, 200);
    assert.equal(shared.body.shared, true);
    const row = (actor: string) => list(actor).then((r) => r.body.conversations.map((c: any) => [c.id, c.shared, c.team, c.unread, c.startedBy]));
    assert.deepEqual(await row("carol"), [["c-1", true, true, false, "alice"]], "in carol's list, not hers yet, never unread");
    assert.deepEqual(await row("dave"), [["c-1", true, true, false, "alice"]], "and dave's");
    assert.deepEqual((await list("carol", "?archived=1")).body.conversations, [], "never among the archived");
    const opened = await get("carol", "c-1");
    assert.equal(opened.status, 200);
    assert.deepEqual(opened.body.participants, ["alice"]);
    assert.deepEqual((await row("carol"))[0]!.slice(0, 3), ["c-1", true, undefined], "opened: hers");

    await say("carol", "c-1", "add a budget");
    assert.deepEqual((await get("alice", "c-1")).body.participants, ["alice", "carol"]);
    const unshared = await update("alice", { session: "c-1", shared: false });
    assert.equal(unshared.body.shared, undefined);
    assert.equal((await get("carol", "c-1")).status, 200, "a participant reads it unshared");
    assert.deepEqual(await row("dave"), [], "out of the list of whoever never opened it");
  });

  it("rename for everyone; archived and seen per viewer; a turn is unread until seen", async () => {
    const { say, list, update } = await boot();
    await say("alice", "c-1", "first");
    await say("bob", "c-1", "second");
    assert.equal((await list("alice")).body.conversations[0].unread, true, "bob's turn is new to alice");
    assert.equal((await update("alice", { session: "c-1", seen: true })).body.unread, false);
    assert.equal((await list("alice")).body.conversations[0].unread, false);

    await update("bob", { session: "c-1", title: "Offsite" });
    assert.equal((await list("alice")).body.conversations[0].title, "Offsite");
    await update("bob", { session: "c-1", title: "" });
    assert.equal((await list("alice")).body.conversations[0].title, "first", "an empty title gives back the first message");

    await update("alice", { session: "c-1", archived: true });
    assert.equal((await list("alice")).body.conversations.length, 0);
    assert.deepEqual((await list("alice", "?archived=1")).body.conversations.map((c: any) => c.id), ["c-1"]);
    assert.equal((await list("bob")).body.conversations.length, 1, "bob's is not archived");
    assert.deepEqual((await list("bob", "?q=first")).body.conversations.map((c: any) => c.id), ["c-1"]);
    assert.equal((await list("bob", "?q=nothing")).body.conversations.length, 0);
  });

  it("a wake turn is shown as a wake; the person's turn shows the job it started", async () => {
    const { say, get, idle } = await boot({
      reply: () => ({ text: "Looking into it.", start: { brief: "Find flights", title: "Flights" }, artifacts: [] }),
    });
    await say("alice", "c-1", "flights?", { wake: true });
    await until(async () => ((await get("alice", "c-1")).body.turns.length === 2 ? true : undefined), "the wake turn");
    await idle();
    const { body } = await get("alice", "c-1");
    const [wake, person] = body.turns;
    assert.equal(person.prompt, "flights?");
    assert.equal(person.jobs.length, 1);
    assert.equal(person.jobs[0].workflow, "job");
    assert.equal(wake.prompt, undefined, "a wake has no person's words");
    assert.deepEqual(wake.wake, { job: person.jobs[0].job, runId: person.jobs[0].runId });
    assert.equal(wake.text, "Summary.");
    assert.equal(wake.delivered, undefined, "the job delivered nothing");
  });

  it("a job's proposal shows under the turn that started it, where its card is; one made elsewhere, or not the reader's, does not", async () => {
    const { say, get, idle } = await boot({
      reply: (body) => (lastUser(body).includes("flights?") ? { text: "Looking into it.", start: { brief: "Find flights", title: "Flights" }, artifacts: [] } : { text: "Hello.", artifacts: [] }),
    });
    const session = "alice/c-1";
    await say("alice", session, "flights?", { wake: true });
    await until(async () => ((await get("alice", session)).body.turns.length === 2 ? true : undefined), "the wake turn");
    await say("alice", session, "thanks");
    await idle();
    const started = (await get("alice", session)).body.turns.find((t: any) => t.jobs.length);
    const { job, runId } = started.jobs[0];
    const root = proposalsRoot(dir);
    const by = { workflow: "builder", path: "builder/agent", job, actor: "alice" };
    const propose = (title: string, b: Record<string, unknown>) => createProposal(root, { step: "task/set-type", input: {}, title, by: { ...by, ...b } as never });
    const ofRun = await propose("by the job's run", { runId, conversation: session });
    const ofChild = await propose("by a run inside the job", { runId: "child-run", conversation: session });
    await propose("by the job, from another conversation", { runId: "elsewhere", conversation: "alice/c-2" });
    await propose("by another job", { runId: "other", job: "not-here", conversation: session });
    const bobs = await propose("by the job, for bob", { runId, conversation: session, actor: "bob" });
    const turns = (await get("alice", session)).body.turns;
    const where = (id: string) => turns.filter((t: any) => t.proposals.some((p: any) => p.id === id)).map((t: any) => t.runId);
    assert.deepEqual(where(ofRun.id), [started.runId], "on the turn that started the job run");
    assert.deepEqual(where(ofChild.id), [started.runId], "a run inside the job: on the turn holding the job's card");
    assert.deepEqual(
      turns.flatMap((t: any) => t.proposals.map((p: any) => p.title)),
      ["by the job's run", "by a run inside the job", "by the job, for bob"],
      "made elsewhere, or by a job not started here, it shows nowhere here",
    );
    // A person's token: every card made in this conversation, whoever's ask
    // made it — bob's too, since a card nobody can see is decided by nobody
    // (2026-11-22). Deciding stays bob's (decideProposal).
    const mine = (await get("alice", session, "", "peer:person")).body.turns.flatMap((t: any) => t.proposals.map((p: any) => p.id));
    assert.deepEqual(mine, [ofRun.id, ofChild.id, bobs.id]);
  });

  it("a wake turn carries what the job run it woke on delivered, resolved, with the run's workflow", async () => {
    const { strut, say, get, idle } = await boot({
      reply: () => ({ text: "Looking into it.", start: { brief: "Find flights", title: "Flights" }, artifacts: [] }),
    });
    await strut.workspace.publishWorkflow("job", "v2", {
      steps: [{ id: "result", type: "pack", config: { text: "found 3", artifacts: [
        { id: "flights", kind: "markdown", title: "Flights", content: "# 3 flights" },
        { id: "fares", title: "Fares", url: "https://example.com/fares" },
      ] } }],
    });
    await say("alice", "c-1", "flights?", { wake: true });
    await until(async () => ((await get("alice", "c-1")).body.turns.length === 2 ? true : undefined), "the wake turn");
    await idle();
    const [wake, person] = (await get("alice", "c-1")).body.turns;
    assert.deepEqual(wake.delivered, [{
      job: person.jobs[0].job,
      runId: person.jobs[0].runId,
      workflow: "job",
      artifacts: [
        { id: "flights", kind: "markdown", title: "Flights", content: "# 3 flights" },
        { id: "fares", kind: "url", title: "Fares", url: "https://example.com/fares" },
      ],
    }]);
    assert.equal(person.delivered, undefined, "a person's turn woke on nothing");
    assert.equal(wake.wakeAsked, undefined, "the job did not stop with an ask");
  });

  it("a wake turn marks wakeAsked when every woken local job stopped with an ask", async () => {
    const { strut, say, get, idle } = await boot({
      reply: () => ({ text: "Planning it.", start: { brief: "Make a plan", title: "Plan" }, artifacts: [] }),
    });
    await strut.workspace.publishWorkflow("job", "v2", {
      steps: [{ id: "result", type: "pack", config: { text: "Drafted the plan.", ask: { message: "Confirm the 2 defaults?" } } }],
    });
    await say("alice", "c-1", "plan it?", { wake: true });
    await until(async () => ((await get("alice", "c-1")).body.turns.length === 2 ? true : undefined), "the wake turn");
    await idle();
    const [wake, person] = (await get("alice", "c-1")).body.turns;
    assert.equal(wake.wakeAsked, true, "the woken local job stopped with an ask");
    assert.equal(person.wakeAsked, undefined, "a person's turn is not a wake");
  });

  it("a list row shows the jobs its turns started — title, running, the pull requests they delivered — and an older record gets them on its next list", async () => {
    const { strut, say, list, idle } = await boot({
      reply: () => ({ text: "On it.", start: { brief: "Fix the login", title: "Login fix" }, artifacts: [] }),
    });
    await strut.workspace.publishWorkflow("job", "v2", {
      steps: [{ id: "result", type: "pack", config: { text: "done", artifacts: [{ id: "pr", kind: "pull_request", title: "Fix login", url: "https://github.com/a/b/pull/5" }] } }],
    });
    await say("alice", "c-1", "fix the login");
    await idle();
    const row = async () => (await list("alice")).body.conversations.find((c: any) => c.id === "c-1");
    const r = await row();
    assert.equal(r.jobs.length, 1);
    assert.deepEqual({ ...r.jobs[0], job: "<id>" }, { job: "<id>", title: "Login fix", prs: [{ url: "https://github.com/a/b/pull/5", title: "Fix login", repo: "a/b", number: 5 }] });
    assert.equal(r.moreJobs, undefined);

    // A record from before jobs were kept: the next list reads them from its turns.
    const file = join(dir, "conversations", "sessions", `${encodeId("c-1")}.json`);
    const rec = JSON.parse(await readFile(file, "utf8"));
    delete rec.jobs;
    await writeFile(file, JSON.stringify(rec));
    const viewer = join(dir, "conversations", "viewers", `${encodeId("alice")}.json`);
    const idx = JSON.parse(await readFile(viewer, "utf8"));
    delete idx.conversations["c-1"].jobs;
    await writeFile(viewer, JSON.stringify(idx));
    assert.equal((await row()).jobs, undefined, "not yet");
    const again = await until(async () => ((await row()).jobs ? await row() : undefined), "the backfill");
    assert.equal(again.jobs[0].title, "Login fix");
  });

  it("a failed turn shows, with its error", async () => {
    const { say, get } = await boot();
    await say("alice", "c-1", "hello");
    await say("alice", "c-1", "boom");
    const { body } = await get("alice", "c-1");
    assert.deepEqual(body.turns.map((t: any) => [t.prompt, t.status]), [["boom", "error"], ["hello", "success"]]);
    assert.ok(body.turns[0].error);
  });

  it("a session from before the index is built from its turn lines: at the first list, and at a read", async () => {
    const { say, list, get } = await boot();
    await say("alice", "old-1", "@acme\nthe old chat");
    await say("alice", "old-2", "another old one");
    // As if the index never was.
    await rm(join(dir, "conversations"), { recursive: true, force: true, maxRetries: 5 });

    const { body } = await list("alice");
    assert.deepEqual(
      body.conversations.map((c: any) => [c.id, c.title, c.turns, c.unread]).sort(),
      [["old-1", "the old chat", 1, false], ["old-2", "another old one", 1, false]],
      "built from the sessions, its history read",
    );

    await rm(join(dir, "conversations"), { recursive: true, force: true, maxRetries: 5 });
    const read = await get("alice", "old-1");
    assert.equal(read.status, 200);
    assert.equal(read.body.turns[0].prompt, "@acme\nthe old chat");
    assert.equal((await get("bob", "old-1")).status, 404, "still alice's alone");
  });

  it("a fork is a new session with the source's messages: the agent remembers", async () => {
    const { strut, requests, say, req, get, as } = await boot();
    await say("alice", "c-1", "my dog is called Rex");
    const fork = await req("/conversations/fork", { method: "POST", body: { session: "c-1" }, headers: as("alice") });
    assert.equal(fork.status, 201, JSON.stringify(fork.body));
    const id = fork.body.id as string;
    assert.match(id, /^alice\/[0-9a-f]{12}$/);
    assert.equal(fork.body.forkedFrom, "c-1");
    assert.equal(fork.body.title, "my dog is called Rex");

    const [src, copy] = await Promise.all([strut.sessionStore.load("c-1"), strut.sessionStore.load(id)]);
    assert.deepEqual(copy?.messages, src?.messages);
    assert.equal(copy?.system, src?.system);
    assert.equal((await get("alice", id)).body.turns.length, 1, "its history shows");
    assert.equal((await get("bob", id)).status, 404, "the forker's alone");

    await say("alice", id, "what is my dog called?");
    assert.ok(JSON.stringify(requests.at(-1).messages).includes("my dog is called Rex"), "the earlier turn is replayed");
    assert.equal((await req("/conversations/fork", { method: "POST", body: { session: "c-1", id }, headers: as("alice") })).status, 409);
  });

  it("wait holds until a turn lands or settles past `since`", async () => {
    const { say, get, req, idle, as } = await boot();
    await say("alice", "c-1", "one");
    const { body: before } = await get("alice", "c-1");

    const t0 = Date.now();
    const quiet = await get("alice", "c-1", `&wait=300&since=${before.rev}`);
    assert.ok(Date.now() - t0 >= 250, "held while nothing changed");
    assert.equal(quiet.body.rev, before.rev);

    const waiting = get("alice", "c-1", `&wait=20000&since=${before.rev}`);
    await new Promise((r) => setTimeout(r, 50));
    const launched = await req(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, { method: "POST", body: { input: { prompt: "two", session: "c-1" } }, headers: as("alice") });
    const landed = await waiting;
    assert.ok(landed.body.rev > before.rev);
    assert.equal(landed.body.turns[0].runId, launched.body.runId, "the new turn, in flight or done");
    await idle();
    const t1 = Date.now();
    const settled = await get("alice", "c-1", `&wait=20000&since=${before.rev}`);
    assert.ok(Date.now() - t1 < 1000, "a `since` behind answers at once");
    assert.equal(settled.body.turns[0].status, "success");
  });

  it("cancelling an in-flight orchestrator turn wakes wait, marks it cancelled, and leaves the session clean", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    const { strut, get, req, idle, as } = await boot({
      hold: () => (calls++ === 0 ? held : Promise.resolve()),
    });
    try {
      const launched = await req(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, {
        method: "POST",
        body: { input: { prompt: "oops typo", session: "c-cancel" } },
        headers: as("alice"),
      });
      assert.equal(launched.status, 202);
      const runId = launched.body.runId as string;
      for (let i = 0; i < 100 && calls === 0; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(calls, 1);

      const initial = await get("alice", "c-cancel");
      assert.equal(initial.status, 200);
      const rev = initial.body.rev as number;

      // Start waiting, then cancel without force.
      const waiting = get("alice", "c-cancel", `&wait=10000&since=${rev}`);
      await new Promise((r) => setTimeout(r, 30));
      const cancelled = await req(`/workflows/${ORCHESTRATOR_WORKFLOW}/runs/${runId}/cancel`, { method: "POST", headers: as("alice") });
      assert.equal(cancelled.status, 202);

      const woke = await waiting;
      assert.ok(woke.body.rev > rev, "cancel woke wait with a higher rev");
      assert.ok(["cancelling", "cancelled"].includes(woke.body.turns[0].status), `expected cancelling/cancelled, got ${woke.body.turns[0].status}`);

      await idle();
      const settled = await get("alice", "c-cancel");
      assert.equal(settled.body.turns[0].status, "cancelled");
      assert.equal(settled.body.turns[0].prompt, "oops typo");
      assert.equal(await strut.sessionStore.load("c-cancel"), null, "cancelled turn committed nothing to the session");
    } finally {
      release();
    }
  });

  it("a person's token sees its own conversations and shared ones; a plain peer none", async () => {
    const { say, list, get, update } = await boot();
    await say("alice", "c-1", "alice's");
    await say("bob", "c-2", "bob's");
    assert.deepEqual((await list("bob", "", "peer:person")).body.conversations.map((c: any) => c.id), ["c-2"]);
    assert.equal((await get("bob", "c-1", "", "peer:person")).status, 404);
    assert.equal((await update("bob", { session: "c-2", seen: true }, "peer:person")).status, 200, "a person's token may change its own");
    await update("alice", { session: "c-1", shared: true });
    assert.equal((await get("bob", "c-1", "", "peer:person")).status, 200);
    const peer = await list("bob", "", "peer");
    assert.deepEqual([peer.status, peer.body.conversations], [200, []], "a plain peer reads, and sees none");
    assert.equal((await get("bob", "c-2", "", "peer")).status, 404);
    assert.equal((await update("bob", { session: "c-2", seen: true }, "peer")).status, 403);
  });

  it("everyone=1: an admin's session lists and reads every person's conversation, without a trace, and forks one as its own; nobody else may ask", async () => {
    const { say, list, get, req, as } = await boot();
    await say("alice", "alice/c-1", "plan the offsite");
    await say("bob", "bob/c-2", "draft the budget");
    const aliceRow = async () => (await list("alice")).body.conversations.map((c: any) => [c.id, c.unread, c.seenAt]);
    const before = await aliceRow();

    const all = await list("root", "?everyone=1");
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.deepEqual(all.body.conversations.map((c: any) => [c.id, c.startedBy, c.unread]), [["bob/c-2", "bob", false], ["alice/c-1", "alice", false]]);
    assert.deepEqual((await list("root", "?everyone=1&q=alice")).body.conversations.map((c: any) => c.id), ["alice/c-1"], "searched by who started it");
    const read = await get("root", "alice/c-1", "&everyone=1");
    assert.equal(read.status, 200);
    assert.deepEqual([read.body.conversation.unread, read.body.participants, read.body.turns[0].prompt], [false, ["alice"], "plan the offsite"]);
    assert.equal((await get("root", "alice/c-1")).status, 404, "without everyone=1 it is not theirs");
    assert.deepEqual((await list("root")).body.conversations, [], "nothing read became theirs");
    assert.deepEqual(await aliceRow(), before, "alice's unread and seen as they were");

    const fork = await req("/conversations/fork", { method: "POST", body: { session: "bob/c-2", everyone: true }, headers: as("root") });
    assert.equal(fork.status, 201, JSON.stringify(fork.body));
    assert.match(fork.body.id, /^root\/[0-9a-f]{12}$/);
    assert.equal(fork.body.forkedFrom, "bob/c-2");
    assert.deepEqual((await list("root")).body.conversations.map((c: any) => c.id), [fork.body.id], "the copy is the admin's");
    assert.deepEqual((await list("bob")).body.conversations.map((c: any) => c.id), ["bob/c-2"], "and not bob's");
    assert.equal((await req("/conversations/fork", { method: "POST", body: { session: "bob/c-2" }, headers: as("root") })).status, 404, "a fork without it reads as before");

    for (const scope of ["peer:person", "peer", "host"] as Scope[]) {
      assert.equal((await list("bob", "?everyone=1", scope)).status, 403, `list as ${scope}`);
      assert.equal((await get("bob", "alice/c-1", "&everyone=1", scope)).status, 403, `read as ${scope}`);
    }
    const personFork = await req("/conversations/fork", { method: "POST", body: { session: "alice/c-1", everyone: true }, headers: as("bob", "peer:person") });
    assert.deepEqual([personFork.status, personFork.body.error], [403, "forbidden: every person's conversations are an admin's read (an admin's session, or the deployment key)"]);
  });

  it("a person's token continues a conversation it took a turn in, or a shared one, as it is; never another's", async () => {
    const { say, req, get, update, idle, requests, as } = await boot();
    // Hive's ids are bare: its turns run with the deployment's key.
    await say("alice", "c-1", "flights to Lisbon?");
    await say("bob", "c-2", "bob's plan");
    const sessionIds = async () => ((await req("/sessions")).body.sessions as Array<{ id: string }>).map((s) => s.id).sort();
    const turn = (actor: string, session: string, prompt: string) =>
      req(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, { method: "POST", body: { input: { prompt, session } }, headers: as(actor, "peer:person") });

    // Alice took a turn in c-1: her token continues it, and the agent remembers.
    const mine = await turn("alice", "c-1", "and hotels?");
    assert.equal(mine.status, 202, JSON.stringify(mine.body));
    await idle();
    const events = (await req(`/workflows/${ORCHESTRATOR_WORKFLOW}/runs/${mine.body.runId}/events`)).body as any[];
    assert.equal(events.find((e) => e.type === "run.start").continues, "c-1");
    assert.ok(JSON.stringify(requests.at(-1).messages).includes("flights to Lisbon?"), "the thread's history was sent");
    assert.deepEqual((await get("alice", "c-1")).body.turns.map((t: any) => t.prompt), ["and hotels?", "flights to Lisbon?"]);
    assert.deepEqual(await sessionIds(), ["c-1", "c-2"], "no peer/c-1");

    // Bob's: refused, and nothing launched.
    const theirs = await turn("alice", "c-2", "let me in");
    assert.equal(theirs.status, 403);
    assert.match(theirs.body.error, /^conversation_not_yours: "c-2"/);
    assert.equal((await get("bob", "c-2")).body.turns.length, 1);

    // Shared, it is hers to join; her turn makes her a participant, so she
    // keeps it once it is unshared.
    await update("bob", { session: "c-2", shared: true });
    assert.equal((await turn("alice", "c-2", "joining")).status, 202);
    await idle();
    await update("bob", { session: "c-2", shared: false });
    assert.equal((await turn("alice", "c-2", "still here")).status, 202);
    await idle();
    assert.deepEqual((await get("bob", "c-2")).body.participants, ["bob", "alice"]);
    // Carol only read it while it was shared: reading is not a turn.
    await update("bob", { session: "c-2", shared: true });
    assert.equal((await get("carol", "c-2")).status, 200);
    await update("bob", { session: "c-2", shared: false });
    assert.equal((await turn("carol", "c-2", "me too")).status, 403);

    // An id that is no conversation stays in the peer namespace, as before.
    assert.equal((await turn("alice", "scratch", "hello")).status, 202);
    await idle();
    assert.deepEqual(await sessionIds(), ["c-1", "c-2", "peer/scratch"]);
  });

  it("a host key (plans/jamie-in-tribes.md §5.1): turns of its own conversations as a linked person, read back; continued by it alone", async () => {
    process.env["STRUT_HOST_KEYS"] = "sphinx:host-token-1";
    const { strut, req, say, list, idle, as } = await boot();
    const ADA = `02${"ab".repeat(32)}`;
    const BOB = `03${"cd".repeat(32)}`;
    const host = (account?: string) => ({ authorization: "Bearer host-token-1", ...(account ? { "x-strut-account": account } : {}) });
    const session = "host/sphinx/3f9a0c21b7e4";
    const launch = { input: { prompt: "Ada: @jamie what did we decide?", session }, wake: true };
    const turn = (account: string | undefined, body: Record<string, unknown>) =>
      req(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, { method: "POST", body, headers: host(account) });

    // A turn needs a linked person: no account, another kind's, or one
    // nobody linked is refused, and nothing launches.
    assert.equal((await turn(undefined, launch)).status, 400);
    assert.equal((await turn("email:ada@example.com", launch)).status, 400);
    const unlinked = await turn(`sphinx:${ADA}`, launch);
    assert.equal(unlinked.status, 403);
    assert.match(unlinked.body.error, /^not_linked: sphinx:02abab/);

    // Ada links her key (through Peel, plans/people-and-hosts.md §2.1). A
    // host links nothing itself, and no longer asks who a key is: a place
    // carries its linker (plans/jamie-in-tribes.md §5.4).
    assert.equal((await req("/hosts/link", { method: "POST", body: { code: "link-abcdefgh", key: ADA }, headers: host() })).status, 403);
    assert.equal((await req(`/hosts/links/${ADA}`, { headers: host() })).status, 403);
    await strut.people.link({ kind: "sphinx", key: ADA }, "ada", { name: "ada on sphinx" });
    await strut.people.link({ kind: "sphinx", key: BOB }, "bob");

    // The workflow as published, on the host's own namespace, a conversation workflow.
    assert.equal((await turn(`sphinx:${ADA}`, { ...launch, params: { model: "x" } })).status, 403);
    assert.equal((await turn(`sphinx:${ADA}`, { ...launch, input: { prompt: "hi", session: "ada/1" } })).status, 403);
    assert.equal((await turn(`sphinx:${ADA}`, { ...launch, input: { prompt: "hi", session: "host/email/1" } })).status, 403);
    assert.equal((await req("/workflows/job/run", { method: "POST", body: { input: { prompt: "x", session } }, headers: host(`sphinx:${ADA}`) })).status, 403);

    // As Ada: woken like her own turn, never an admin's.
    const ok = await turn(`sphinx:${ADA}`, launch);
    assert.equal(ok.status, 202, JSON.stringify(ok.body));
    assert.equal(ok.body.wake, true);
    await idle();
    const start = ((await req(`/workflows/${ORCHESTRATOR_WORKFLOW}/runs/${ok.body.runId}/events`)).body as any[]).find((e) => e.type === "run.start");
    assert.deepEqual([start.origin, start.host, start.actor, start.wakeAsked], ["host", "sphinx", "ada", true]);

    // The host reads its own conversations, whoever spoke, and no other.
    const read = await req(`/conversations/item?id=${encodeURIComponent(session)}`, { headers: host() });
    assert.equal(read.status, 200);
    assert.equal(read.body.conversation.host, "sphinx");
    assert.deepEqual(read.body.turns.map((t: any) => [t.prompt, t.status]), [["Ada: @jamie what did we decide?", "success"]]);
    await say("bob", "c-2", "bob's own");
    assert.equal((await req("/conversations/item?id=c-2", { headers: host() })).status, 404);
    // Listed for Ada, who took a turn, with its host; for nobody named "host".
    assert.deepEqual((await list("ada")).body.conversations.map((c: any) => [c.id, c.host]), [[session, "sphinx"]]);
    assert.deepEqual((await list("host")).body.conversations, []);

    // Continued by its host alone; Ada forks it to continue it in the app.
    const hers = await req(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, { method: "POST", body: { input: { prompt: "from the app", session } }, headers: as("ada", "peer:person") });
    assert.equal(hers.status, 403);
    assert.match(hers.body.error, /^conversation_hosted: /);
    const fork = await req("/conversations/fork", { method: "POST", body: { session }, headers: as("ada", "peer:person") });
    assert.equal(fork.status, 201, JSON.stringify(fork.body));
    assert.ok(fork.body.id.startsWith("ada/"));
    assert.equal(fork.body.host, undefined);

    // A proposal made there: decided as the person the turn ran as, never as an admin.
    const root = proposalsRoot(dir);
    const by = { workflow: ORCHESTRATOR_WORKFLOW, runId: ok.body.runId, path: "orchestrator/agent", conversation: session, actor: "ada" };
    const install = await createProposal(root, { step: "package/install", input: {}, title: "Install a package", approver: "admin", by });
    const decide = (id: string, account: string, action = "accept") => req(`/proposals/${id}/decide`, { method: "POST", body: { action }, headers: host(account) });
    const refused = await decide(install.id, `sphinx:${ADA}`);
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /^admin_required:/);
    assert.equal((await decide(install.id, `sphinx:${BOB}`, "reject")).status, 403, "not Bob's");
    assert.equal((await decide(install.id, `sphinx:${ADA}`, "reject")).status, 200);
    const elsewhere = await createProposal(root, { step: "package/install", input: {}, title: "x", by: { ...by, conversation: "ada/other" } });
    assert.equal((await decide(elsewhere.id, `sphinx:${ADA}`, "reject")).status, 404);

    // Nothing else opens to the host key.
    for (const [method, path] of [["GET", "/workflows"], ["GET", "/conversations"], ["POST", "/conversations/fork"], ["GET", "/people"], ["POST", `/workflows/${ORCHESTRATOR_WORKFLOW}/runs/${ok.body.runId}/cancel`], ["POST", `/workflows/${ORCHESTRATOR_WORKFLOW}/v1/run`]] as const) {
      assert.equal((await req(path, { method, headers: host(`sphinx:${ADA}`), ...(method === "POST" ? { body: {} } : {}) })).status, 403, `${method} ${path}`);
    }
  });

  it("end-to-end: tracks cacheModel/cacheMode/cacheExpiresAt, enforces effort lock across same-model/switch/failure/fork/child-job", async () => {
    const { strut, requests, say, req, get, as } = await boot({
      reply: (body) =>
        lastUser(body).includes("start-job")
          ? { text: "On it.", start: { brief: "check it", title: "Check" }, artifacts: [] }
          : { text: "Hello.", artifacts: [] },
    });
    const jobEfforts: unknown[] = [];
    await strut.workspace.publishWorkflow("job", "v2", {
      params: { reasoning: "medium" },
      steps: [{ id: "result", type: "pack", config: { text: "{{ params.reasoning }}", artifacts: [] } }],
    });
    // Turn 1: Anthropic sonnet at "high" → timed 1h cache anchored to request start.
    await say("alice", "alice/e2e", "hello", { params: { reasoning: "high" } });
    const v1 = (await get("alice", "alice/e2e")).body.conversation;
    assert.equal(v1.reasoning, "high");
    assert.equal(v1.cacheModel, "anthropic/claude-sonnet-5-5");
    assert.equal(v1.cacheMode, "timed");
    assert.ok(v1.cacheExpiresAt, "timed model exposes cacheExpiresAt");

    // Turn 2: same model while warm with requested "low" → server holds "high".
    await say("alice", "alice/e2e", "still sonnet", { params: { reasoning: "low" } });
    assert.equal((await get("alice", "alice/e2e")).body.conversation.reasoning, "high");
    assert.equal(requests.at(-1).output_config?.effort, "high", "server enforced held effort on the wire");

    // Turn 3: failed turn ("boom") → does NOT advance cacheExpiresAt.
    const expBeforeFail = (await get("alice", "alice/e2e")).body.conversation.cacheExpiresAt;
    await new Promise((r) => setTimeout(r, 20));
    await say("alice", "alice/e2e", "boom", { params: { reasoning: "low" } });
    const afterFail = (await get("alice", "alice/e2e")).body.conversation;
    assert.equal(afterFail.cacheExpiresAt, expBeforeFail, "failed turn never advances cache timer");
    assert.equal(afterFail.cacheModel, "anthropic/claude-sonnet-5-5");

    // Fork keeps cacheExpiresAt and cacheModel unchanged (does NOT reset to now).
    await new Promise((r) => setTimeout(r, 20));
    const forked = await req("/conversations/fork", { method: "POST", body: { session: "alice/e2e" }, headers: as("alice") });
    assert.equal(forked.status, 201);
    assert.equal(forked.body.cacheExpiresAt, expBeforeFail, "fork keeps source cacheExpiresAt");
    assert.equal(forked.body.cacheModel, "anthropic/claude-sonnet-5-5");
    assert.equal(forked.body.cacheMode, "timed");

    // Turn 4: switching model mid-chat (sonnet → opus) unlocks effort immediately.
    await say("alice", "alice/e2e", "start-job", { params: { model: "anthropic/claude-opus-5-5", reasoning: "low" } });
    const afterSwitch = (await get("alice", "alice/e2e")).body.conversation;
    assert.equal(afterSwitch.reasoning, "low", "model switch unlocked effort");
    assert.equal(afterSwitch.cacheModel, "anthropic/claude-opus-5-5");
    assert.equal(requests.at(-1).output_config?.effort, "low", "switched model sent new effort");
    // Child job started by Turn 4 inherited the conversation's active effort ("low").
    const turns = (await get("alice", "alice/e2e")).body.turns;
    const startedJob = turns[0].jobs[0];
    assert.ok(startedJob, "turn started a job");
    const jobSummary = await strut.store.getRunSummary("job", startedJob.runId);
    jobEfforts.push((jobSummary?.output as { text?: string } | undefined)?.text);
    assert.deepEqual(jobEfforts, ["low"], "child job inherited active conversation effort");
  });

  it("end-to-end: resolves 'Default' (no params.model) via STRUT_DEFAULT_MODEL when orchestrator has model: null", async () => {
    const savedDefault = process.env["STRUT_DEFAULT_MODEL"];
    const requests: any[] = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        requests.push(JSON.parse(raw));
        res.writeHead(200, { "content-type": "text/event-stream" }).end(answer({ text: "Hi.", artifacts: [] }));
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as any).port}`;
    process.env["STRUT_DEFAULT_MODEL"] = "anthropic/claude-opus-5-5";
    try {
      const strut = await createStrut({
        workspace: new WorkspaceManager(dir),
        store: new MemoryRunStore(),
        serveUi: false,
        enableChat: false,
        scheduler: false,
        job: false,
        builder: false,
        autoResume: false,
        orchestrator: { model: null },
        resolveActor: (c) => c.req.header("x-test-actor"),
      });
      const as = (actor: string) => ({ "content-type": "application/json", "x-test-actor": actor });
      const launch = async (body: Record<string, unknown>) => {
        const res = await strut.app.request(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, { method: "POST", body: JSON.stringify(body), headers: as("alice") });
        assert.equal(res.status, 202);
        await until(async () => (((await (await strut.app.request("/runs/active")).json()) as unknown[]).length ? undefined : true), "idle");
      };
      // Turn 1: Default resolves to STRUT_DEFAULT_MODEL (anthropic/claude-opus-5-5).
      await launch({ input: { prompt: "first", session: "alice/def" }, params: { reasoning: "high" } });
      const view1 = (await (await strut.app.request("/conversations/item?id=alice%2Fdef", { headers: as("alice") })).json()) as any;
      assert.equal(view1.conversation.cacheModel, "anthropic/claude-opus-5-5");
      assert.equal(view1.conversation.cacheMode, "timed");
      // Turn 2: Default still resolves to anthropic/claude-opus-5-5 → same warm model → effort stays locked at "high".
      await launch({ input: { prompt: "second", session: "alice/def" }, params: { reasoning: "low" } });
      assert.equal(requests.at(-1).output_config?.effort, "high");
      // Turn 3: Deployment default flips to claude-sonnet-5-5 → Default resolves to different canonical model → effort unlocks!
      process.env["STRUT_DEFAULT_MODEL"] = "anthropic/claude-sonnet-5-5";
      await launch({ input: { prompt: "third", session: "alice/def" }, params: { reasoning: "low" } });
      assert.equal(requests.at(-1).output_config?.effort, "low");
      const view3 = (await (await strut.app.request("/conversations/item?id=alice%2Fdef", { headers: as("alice") })).json()) as any;
      assert.equal(view3.conversation.cacheModel, "anthropic/claude-sonnet-5-5");
    } finally {
      if (savedDefault === undefined) delete process.env["STRUT_DEFAULT_MODEL"];
      else process.env["STRUT_DEFAULT_MODEL"] = savedDefault;
    }
  });
});
