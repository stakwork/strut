/**
 * JAMIE RUNS A TEST AND REPORTS BACK (plans/job-evals.md item 6), end to end
 * on a graph workspace with the seeded orchestrator and a stand-in model.
 * Two past jobs are done first. Then a chat turn asks to test a change to a
 * page on them for $5: Jamie starts an `Experiment` job with that budget. The
 * job makes the two jobs its cases, asks for the estimate, starts the test,
 * and is refused Use it while the test runs. Each case is replayed on both
 * wordings and the pairs are judged (the stand-in judge prefers the changed
 * wording's work). When the last pair is judged the job is woken with
 * `[test-done]`; it reads the test, reports, and calls knowledge/use, which
 * waits in the chat as the person's Use it card. OFFLINE: no provider.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphBackend } from "./backend.js";
import { projectionsSettled } from "./projector.js";
import { testBackends } from "./test-util.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { createStrut, type Strut } from "../createStrut.js";
import type { StepContext } from "../core.js";
import { jobRoot, readJobRecord } from "../jobs.js";
import type { ProposalsCapability } from "../proposals.js";
import { createRegistry } from "../steps/registry.js";
import { MemoryRunStore, type RunStore } from "../store.js";
import type { TrialsCapability } from "../trials.js";

const asAdmin = () =>
  ({ workflow: "__run_step__", path: "__run_step__", app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true } }) as unknown as StepContext;

const sse = (o: unknown) => `event: ${(o as { type: string }).type}\ndata: ${JSON.stringify(o)}\n\n`;
const toolUse = (id: string, name: string, input: unknown) =>
  sse({
    type: "message_start",
    message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } },
  }) +
  sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } }) +
  sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
  sse({ type: "content_block_stop", index: 0 }) +
  sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } }) +
  sse({ type: "message_stop" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The page under test, the kind the past jobs were: a job reads it at the head of its turn. */
const PAGE = "Notes Style";
const BASE_DOCS = "Write the notes plainly.";
const CHANGED_DOCS = "Write the notes the CHANGED-WAY: a heading for each part.";
const ASK = "Test this change to Notes Style on my last two jobs, $5";
/** The turn a test's end sends the job (the Experiment page names the tag too). */
const WOKEN = /\[test-done\] Test \S+ finished/;
/** Marks the stand-in job agent's own system prompt. */
const JOB_SYSTEM = "TEST-JOB-AGENT";

type Msg = { role: string; content: unknown };
const textOf = (m: Msg | undefined): string => (m ? (typeof m.content === "string" ? m.content : JSON.stringify(m.content)) : "");
const isToolResult = (m: Msg) => Array.isArray(m.content) && m.content.some((b: { type?: string }) => b.type === "tool_result");
/** A person's (or strut's) message opens a turn: text, perhaps after the last turn's closing tool result. */
const opensTurn = (m: Msg) => m.role === "user" && (typeof m.content === "string" || (Array.isArray(m.content) && m.content.some((b: { type?: string }) => b.type === "text")));
/** The text of a message's text blocks. */
const said = (m: Msg | undefined): string =>
  !m ? "" : typeof m.content === "string" ? m.content : (m.content as Array<{ type?: string; text?: string }>).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");

for (const tb of testBackends()) describe(`an Experiment from a chat, on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let provider: http.Server;
  let dir = "";
  let store: RunStore;
  const struts: Strut[] = [];
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "STRUT_API_KEY", "AI_SDK_LOG_WARNINGS"];
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

  /** What the Experiment job's stand-in needs and saw. */
  const exp: { claim: string; jobs: string[]; test: string; estimate?: unknown; early?: string; woken?: string; checks?: string } = { claim: "", jobs: [], test: "" };
  /** Each judge call: which label held the changed wording's work, and what it answered. */
  const judged: Array<{ changedIs: string; better: string }> = [];

  /** The Experiment job's turns, a tool call at a time: what it does after `done` calls this turn. */
  const experiment = (prompt: string, done: Msg[]): [string, unknown] => {
    const results = done.filter(isToolResult).map(textOf);
    const last = results.at(-1) ?? "";
    if (WOKEN.test(prompt)) {
      exp.woken = prompt;
      if (results.length === 0) return ["knowledge_checks", { concept: PAGE }];
      if (results.length === 1) {
        exp.checks = last;
        return ["knowledge_use", { test: exp.test }];
      }
      return ["final_answer", { text: "The test is done. The changed wording won 2 of 2 pairs.\n\n| Case | Won | Lost | Same |\n|---|---|---|---|\n| apples | 1 | 0 | 0 |\n| pears | 1 | 0 | 0 |", artifacts: [] }];
    }
    const change = { concept: PAGE, docs: CHANGED_DOCS, n: 1 };
    switch (results.length) {
      case 0:
        return ["knowledge_cases", { claim: exp.claim, fromJob: exp.jobs[0] }];
      case 1:
        return ["knowledge_cases", { claim: exp.claim, fromJob: exp.jobs[1] }];
      case 2:
        return ["knowledge_test", { ...change, estimate: true }];
      case 3:
        exp.estimate = last;
        return ["knowledge_test", change];
      case 4: {
        exp.test = /\\?"test\\?":\\?"([^"\\]+)/.exec(last)?.[1] ?? "";
        return ["knowledge_use", { test: exp.test }];
      }
      default:
        exp.early = results[4];
        return ["final_answer", { text: `Started test ${exp.test}.`, artifacts: [] }];
    }
  };

  before(async () => {
    let n = 0;
    provider = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const body = JSON.parse(raw) as { system?: unknown; messages: Msg[] };
        const say = (name: string, input: unknown) => res.end(toolUse(`toolu_${++n}`, name, input));
        res.writeHead(200, { "content-type": "text/event-stream" });
        const system = JSON.stringify(body.system ?? "");
        // A check's judge: every claim holds.
        if (system.includes("You judge whether a piece of work did what a rule says")) return say("final_answer", { supports: true, content: "it did" });
        // The pair judge (its words are the Judging Deliverables page): the changed wording's work is better.
        if (system.includes("You compare two pieces of work")) {
          const prompt = textOf(body.messages[0]);
          const y = prompt.indexOf("DELIVERABLE Y");
          const changedIs = prompt.indexOf("CHANGED-WAY") > y ? "Y" : "X";
          judged.push({ changedIs, better: changedIs });
          return say("final_answer", { better: changedIs, reason: `${changedIs} has a heading for each part` });
        }
        // Where the turn began: its last message that is not a tool's result.
        let at = body.messages.length - 1;
        while (at > 0 && !opensTurn(body.messages[at]!)) at--;
        const prompt = said(body.messages[at]);
        const done = body.messages.slice(at + 1);
        if (system.includes(JOB_SYSTEM)) {
          if (prompt.includes("Kind: Experiment") || WOKEN.test(prompt)) {
            const [tool, input] = experiment(prompt, done);
            return say(tool, input);
          }
          // A notes job, the past one or a replay's: written the way its kind's page says.
          const changed = prompt.includes("CHANGED-WAY");
          return say("final_answer", { text: changed ? "Notes, with a heading for each part (CHANGED-WAY)." : "Notes, written plainly.", artifacts: [{ title: changed ? "Notes with headings (CHANGED-WAY)" : "Plain notes", content: "notes" }] });
        }
        // The orchestrator (Jamie).
        if (done.some(isToolResult)) return say("final_answer", { text: "On it.", artifacts: [] });
        if (prompt.includes("<<<job reply")) {
          const reply = prompt.includes("CHANGED-WAY") ? "Your notes are ready, with a heading for each part (CHANGED-WAY)." : prompt.includes("The test is done") ? "The test is done: the change won 2 of 2. Use it is on the card." : "Your notes are ready.";
          return say("final_answer", { text: reply, artifacts: [] });
        }
        if (prompt.includes(ASK)) return say("final_answer", { text: "Starting the test.", artifacts: [], start: { brief: `${ASK}. Jobs: ${exp.jobs.join(", ")}`, title: "Notes Style test", kind: "Experiment", budgetUsd: 5 } });
        const topic = /notes about (\w+)/.exec(prompt)?.[1];
        if (topic) return say("final_answer", { text: "On it.", artifacts: [], start: { brief: `Write notes about ${topic}`, title: `Notes on ${topic}`, kind: PAGE } });
        say("final_answer", { text: "Hello.", artifacts: [] });
      });
    });
    await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["AI_SDK_LOG_WARNINGS"] = "false";
    delete process.env["STRUT_API_KEY"];
    backend = await tb.open();
    await tb.wipe(backend);
    const { seedStrutDomain } = await import("./schema-seed.js");
    await seedStrutDomain(backend);
    backend.schemas.invalidate();
  });
  after(async () => {
    provider.close();
    await tb.close(backend);
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });
  beforeEach(async () => {
    await tb.clear(backend);
    dir = join(tmpdir(), `strut-experiment-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    store = new MemoryRunStore();
  });
  afterEach(async () => {
    await projectionsSettled(backend);
    for (const s of struts.splice(0)) await s.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const boot = async (): Promise<Strut> => {
    const strut = await createStrut({
      workspace: new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") }),
      store,
      registry: await createRegistry([]),
      dataDir: dir,
      serveUi: false, enableChat: false, scheduler: false, stt: false, autoResume: false, wakeDelayMs: 0,
      job: false, builder: false, orchestrator: {},
      resolveActor: (c) => c.req.header("x-test-actor"),
    });
    struts.push(strut);
    await strut.secretStore.set("STRUT_DEFAULT_MODEL", "anthropic/claude-sonnet-5-5");
    return strut;
  };
  const trialsOf = (strut: Strut) => (strut.services as unknown as { trials: TrialsCapability }).trials;
  const ok = <T extends object>(r: T | { error: string }): T => {
    assert.ok(!("error" in r), "error" in r ? r.error : "");
    return r as T;
  };
  /** A person's message in the chat, with the wake asked for. */
  const say = async (strut: Strut, prompt: string, session: string) => {
    const res = await strut.app.request("/workflows/orchestrator/run", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-actor": "alice" },
      body: JSON.stringify({ input: { prompt, session }, wake: true }),
    });
    assert.equal(res.status, 202, await res.text());
  };
  /** Wait for `pred`, polling. */
  const until = async <T>(what: string, pred: () => Promise<T | undefined | false>, ms = 120_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await pred();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(50);
    }
  };
  /** The chat's turns that have ended, oldest first. */
  const endedTurns = async (session: string) => {
    const sums = await Promise.all((await store.listRuns("orchestrator")).map((id) => store.getRunSummary("orchestrator", String(id))));
    return sums.filter((r) => r && r.status !== "running" && r.status !== "waiting" && (r.input as { session?: string } | undefined)?.session === session).map((r) => r!);
  };
  /** A job, once its runs all ended, by its title. */
  const jobTitled = (strut: Strut, title: string) =>
    until(`the job "${title}"`, async () => {
      const rec = (await strut.services.jobs!.list({})).jobs.find((j) => j.title === title);
      const runs = rec ? (await readJobRecord(jobRoot(dir, rec.job)))?.runs ?? [] : [];
      const sums = await Promise.all(runs.map((r) => store.getRunSummary(r.workflow, r.runId)));
      return rec && runs.length && sums.every((s) => s && s.status !== "running" && s.status !== "waiting") ? rec.job : undefined;
    });

  it("a chat turn starts a $5 Experiment; its two-case test runs, the job is woken when the last pair is judged, and the chat shows the result and a Use it card", async () => {
    const strut = await boot();
    // The job: one agent with an Experiment's tools, its kind's page at the
    // head of the turn, and knowledge/use a card the person accepts.
    await strut.workspace.publishWorkflow("job", "v1", {
      steps: [
        { id: "kindPage", type: "context/concept", config: { name: "{{ input.kind }}" } },
        {
          id: "work",
          type: "agent",
          config: {
            cwd: ".",
            session: "{{ input.session || $job }}",
            mcp: false,
            toolFilter: ["none"],
            maxSteps: 12,
            system: `${JOB_SYSTEM}: a job.`,
            prompt: "{{ input.kind ? 'Kind: ' + input.kind + '\\n' + kindPage.text + '\\n\\n' : '' }}{{ input.prompt }}",
            agentTools: ["knowledge/checks", "knowledge/cases", "knowledge/test", "knowledge/sample", "knowledge/use"],
            approve: ["knowledge/use"],
            schema: { type: "object", required: ["text", "artifacts"], properties: { text: { type: "string" }, artifacts: { type: "array", items: { type: "object" } } } },
          },
        },
        { id: "result", type: "pack", config: { text: "{{ work.object?.text || work.text }}", artifacts: "{{ work.object?.artifacts || work.artifacts }}" } },
      ],
    });
    // The page the past jobs were done by, a check on it.
    await backend.nodes.writeMany([{ type: "Concept", data: { name: PAGE, description: "Notes on a topic", docs: BASE_DOCS } }]);
    const trials = trialsOf(strut);
    const check = ok(await trials.addCheck({ concept: PAGE, text: "The notes are what the person asked for" }, asAdmin()));
    exp.claim = check.id;

    // Two past jobs, each from a message in a chat of its own.
    await say(strut, "Write notes about apples", "alice-apples");
    exp.jobs.push(await jobTitled(strut, "Notes on apples"));
    await say(strut, "Write notes about pears", "alice-pears");
    exp.jobs.push(await jobTitled(strut, "Notes on pears"));
    await sleep(20);

    // The ask: Jamie starts an Experiment job with the person's $5.
    const session = "alice-experiment";
    await say(strut, ASK, session);
    const job = await until("the Experiment job", async () => (await strut.services.jobs!.list({})).jobs.find((j) => j.title === "Notes Style test")?.job);
    const rec = await readJobRecord(jobRoot(dir, job));
    assert.equal(rec?.budgetUsd, 5, "the person's budget");

    // Its first turn: two cases from the past jobs, the estimate, the test
    // started, and Use it refused while it runs.
    await until("the test to start", async () => exp.early !== undefined);
    assert.match(String(exp.estimate), /\\?"replays\\?":4/, `two cases, one replay a side: ${exp.estimate}`);
    assert.match(String(exp.estimate), /\\?"pairs\\?":2/);
    assert.match(String(exp.estimate), /\\?"started\\?":false/);
    assert.ok(exp.test, "the test's id");
    assert.match(String(exp.early), /still running; Use it is offered once every pair is judged/);
    const cases = (await trials.checks(PAGE))!.checks.find((c) => c.id === check.id)!.cases;
    assert.deepEqual(cases.map((c) => c.source?.job).sort(), [...exp.jobs].sort(), "the two past jobs are its cases");

    // When the last pair is judged, the job is woken, reads the test and offers Use it.
    await until("the wake", async () => exp.woken !== undefined, 180_000);
    assert.match(exp.woken!, /\[test-done\] Test \S+ finished: every pair is judged\. The change won 2, lost 0 and tied 0/);
    assert.equal(judged.length, 4, "two pairs, each asked in both orders");
    assert.ok(judged.every((j) => j.better === j.changedIs));

    // The chat: a wake turn with the job's report, and a Use it card waiting for the person.
    const proposals = (strut.services as unknown as { proposals: ProposalsCapability }).proposals;
    const card = await until("the Use it card", async () => (await proposals.list({})).find((p) => p.step === "knowledge/use" && p.status === "pending"));
    assert.equal((card.input as { test?: string }).test, exp.test);
    assert.match(String(exp.checks), /pairs/, "the woken job read the test's rows");
    assert.equal(card.by.job, job);
    assert.equal(card.by.conversation ?? card.by.session, session, "it shows in the chat that asked");
    const wake = await until("the chat's wake turn", async () => (await endedTurns(session)).find((r) => /The test is done/.test(JSON.stringify(r.output ?? ""))));
    assert.equal(wake.status, "success");
    assert.equal(judged.length, 4, "nothing judged again");
  });
});
