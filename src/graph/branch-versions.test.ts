/**
 * A branch that names other VERSIONS of workflows and steps
 * (src/branch-versions.ts, specs/EVAL_SPEC.md §4), end to end on each engine:
 * a whole strut on a graph workspace, its steps published into it. Every run
 * on the branch uses the versions it names, whichever way it reaches them,
 * and says so on its record; every other run, and every check, uses the live
 * ones, and nothing live changes.
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BranchesCapability, ConceptBranch } from "../branches.js";
import type { GraphBackend } from "./backend.js";
import { projectionsSettled } from "./projector.js";
import { testBackends } from "./test-util.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import type { RunEvent } from "../core.js";
import { createStrut, type Strut } from "../createStrut.js";
import { ORCHESTRATOR_WORKFLOW } from "../orchestrator-seed.js";
import type { ParkWaker } from "../park.js";
import { MemoryRunStore, type RunStore } from "../store.js";
import { subjectsOfRun } from "../verify.js";

const sse = (o: unknown) => `event: ${(o as { type: string }).type}\ndata: ${JSON.stringify(o)}\n\n`;
/** The model's answer: one tool call, or what it says. */
const answer = (block: { name: string; input: unknown } | string) =>
  [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: typeof block === "string" ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${randomUUID()}`, name: block.name, input: {} } },
    { type: "content_block_delta", index: 0, delta: typeof block === "string" ? { type: "text_delta", text: block } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: typeof block === "string" ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ].map(sse).join("");

/** What the published `wait/for` step reads, from this process. */
const answers = new Map<string, unknown>();
(globalThis as Record<string, unknown>)["__branchVersionAnswers"] = answers;

for (const tb of testBackends()) describe(`a branch's versions, on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let provider: http.Server;
  let dir = "";
  let store: RunStore;
  let strut: Strut;
  let waker: ParkWaker;
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "STRUT_API_KEY", "AI_SDK_LOG_WARNINGS"];
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

  // ── the server, over HTTP ──
  const send = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const res = (path: string, init?: RequestInit) => strut.app.request(path, init);
  const json = async <T = Record<string, any>>(path: string, init?: RequestInit): Promise<T> => {
    const r = await res(path, init);
    assert.ok(r.status < 300, `${path}: ${r.status} ${await r.clone().text()}`);
    return (await r.json()) as T;
  };
  const until = async <T>(find: () => Promise<T | undefined> | T | undefined, what: string, ms = 30_000): Promise<T> => {
    for (const end = Date.now() + ms; ; ) {
      const v = await find();
      if (v !== undefined) return v;
      if (Date.now() > end) throw new Error(`${what} never happened`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const ended = (workflow: string, runId: string, status?: string) =>
    until(async () => {
      const s = await store.getRunSummary(workflow, runId);
      return s && (!status || s.status === status) ? s : undefined;
    }, `${workflow} ${runId} ${status ?? "ending"}`);
  /** Launch over HTTP, wait for the end: its output, and its events. */
  const launch = async (workflow: string, branch?: string, path = `/workflows/${workflow}/run`, expect = "success") => {
    const { runId } = await json(path, send("POST", { input: {}, ...(branch ? { branch } : {}) }));
    const { status, output, error } = await ended(workflow, runId);
    if (expect !== status) assert.fail(`${workflow} ended ${status}: ${error?.message}`);
    return { runId: runId as string, output: output as any, error, events: await store.getRunEvents(workflow, runId) };
  };
  const startAt = (events: RunEvent[], path: string) => events.find((e) => e.type === "step.start" && e.path === path)!;

  // ── what is published ──
  /** A step whose version is the word it says. */
  const saying = (type: string, word: string) =>
    `import { z, defineStep } from "strut";\nexport default defineStep({ type: "${type}", description: "Say the word", input: z.object({}), output: z.any(), async run() { return { word: "${word}" }; } });\n`;
  const publishStep = async (type: string, code: string): Promise<string> => {
    const r = await json("/steps", send("POST", { name: type, code }));
    return r["version"];
  };
  const publishFlow = async (name: string, lines: string[]): Promise<string> => (await strut.workspace.publishWorkflowByContent(name, [`name: ${name}`, ...lines, ""].join("\n"))).version;
  /** v1 live and v2 beside it, never live once this returns. */
  const twoSteps = async (type: string, v1: string, v2: string) => {
    assert.equal(await publishStep(type, v1), "v1");
    assert.equal(await publishStep(type, v2), "v2");
    await json(`/steps/${type}/active`, send("PUT", { version: "v1" }));
  };
  const twoFlows = async (name: string, v1: string[], v2: string[]) => {
    assert.equal(await publishFlow(name, v1), "v1");
    assert.equal(await publishFlow(name, v2), "v2");
    await json(`/workflows/${name}/active`, send("PUT", { version: "v1" }));
  };
  const branch = (name: string, versions: unknown, more: object = {}) => json<ConceptBranch>("/branches", send("POST", { name, from: "empty", versions, ...more }));
  const one = (type: string, config: object = {}) => ["steps:", "  - id: s", `    type: ${type}`, `    config: ${JSON.stringify(config)}`];
  const hashOf = async (workflow: string, version: string) => (await strut.workspace.getWorkflowHash(workflow, version))!;
  const stepHash = async (type: string, version: string) => (await strut.workspace.getStepMetadata(type))!.versions[version]!.hash!;
  /** What is live, whole. */
  const live = async () => JSON.stringify([await strut.workspace.getActiveStepHashes(), await Promise.all((await strut.workspace.listWorkflows()).map(async (w) => [w.name, w.activeVersion]))]);

  before(async () => {
    // The model: an agent told to `use` a tool calls it once, then says what came back.
    provider = http.createServer((req, r) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const { messages } = JSON.parse(raw) as { messages: Array<{ role: string; content: unknown }> };
        const last = messages.at(-1);
        const result = Array.isArray(last?.content) ? (last!.content as Array<{ type?: string; content?: unknown }>).find((c) => c.type === "tool_result") : undefined;
        const say = (name: string, input: unknown) => r.end(answer({ name, input }));
        r.writeHead(200, { "content-type": "text/event-stream" });
        if (JSON.stringify(messages).includes("<<<job reply")) return say("final_answer", { text: "The job is done.", artifacts: [] });
        const use = /USE (\w+)/.exec(JSON.stringify(messages[0]))?.[1];
        if (use) return result ? r.end(answer(JSON.stringify(result.content))) : say(use, {});
        if (!result && /DO THIS/.test(JSON.stringify(last))) return say("job_start", { prompt: "Do the thing.", title: "The thing" });
        say("final_answer", { text: "I started a job.", artifacts: [] });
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
    dir = join(tmpdir(), `strut-branch-versions-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    store = new MemoryRunStore();
    // Strut's own registry: a step is published into it, so it has versions.
    strut = await createStrut({
      workspace: new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") }),
      store, dataDir: dir,
      serveUi: false, enableChat: false, scheduler: false, stt: false, autoResume: false, wakeDelayMs: 0,
      job: false, builder: false, orchestrator: {},
    });
    waker = strut.parking.register("ans", { settled: async (on) => answers.has(on) });
    await strut.secretStore.set("STRUT_DEFAULT_MODEL", "anthropic/claude-sonnet-4-5");
    // The step every case turns on, and the workflow that runs it: v1 live, v2 for a branch.
    await twoSteps("say/word", saying("say/word", "plain"), saying("say/word", "LOUD"));
    const child = (from: string) => ["steps:", "  - id: say", "    type: say/word", "  - id: out", "    type: pack", `    config: { from: ${from}, word: "{{ say.word }}" }`];
    await twoFlows("child", child("one"), child("two"));
    // Reached through a subflow by a workflow the branch says nothing of.
    await publishFlow("top", ["steps:", "  - id: kid", "    type: subflow", "    config: { workflow: child }", "  - id: out", "    type: pack", '    config: { from: "{{ kid.from }}", word: "{{ kid.word }}" }']);
    await branch("next", { workflows: { child: "v2" }, steps: { "say/word": "v2" } });
  });
  after(async () => {
    await strut?.close();
    provider.close();
    await tb.close(backend);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });
  afterEach(() => projectionsSettled(backend));

  it("one trial of two arms: main runs the live versions and the branch its own, a workflow through a subflow and a step in it; each run says what it ran, the check judges with its live version, and nothing live changed", async () => {
    // The check's own step is on the branch's list too: there it would fail every sample.
    const check = (supports: string) =>
      `import { z, defineStep } from "strut";\nexport default defineStep({ type: "check/loud", input: z.object({ word: z.string().default("") }), output: z.any(), async run({ word }) { return { supports: ${supports}, content: "said " + word }; } });\n`;
    await twoSteps("check/loud", check('word === "LOUD"'), check("false"));
    await branch("arm", { workflows: { child: "v2" }, steps: { "say/word": "v2", "check/loud": "v2" } });
    const { buildClaimsAuthoring } = await import("../claims-authoring.js");
    const claims = buildClaimsAuthoring({ graph: backend, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
    const added = await claims.addClaim(
      { subjects: [{ kind: "workflow", name: "top" }], text: "It is loud", checks: [{ type: "check/loud", config: { word: "{{ input.output.word }}" }, policy: "manual" }] },
      { publisher: "ada", scoped: false },
    );
    assert.ok("ok" in added, JSON.stringify(added));
    // Claims about what the branch changes, judged by the same runs' other checks.
    const about = await Promise.all((["workflow", "step"] as const).map(async (kind) => {
      const made = await claims.addClaim(
        { subjects: [{ kind, name: kind === "workflow" ? "child" : "say/word" }], text: `Its ${kind} is loud`, checks: [{ type: "check/loud", config: { word: "{{ input.output.word }}" } }] },
        { publisher: "ada", scoped: false },
      );
      assert.ok("ok" in made, JSON.stringify(made));
      return { kind, id: made.id };
    }));
    const { trials } = strut.services as unknown as { trials: import("../trials.js").TrialsCapability };
    const set = await trials.setCases({ claim: added.id, cases: [{ workflow: "top", input: {} }] });
    assert.ok(!("error" in set), JSON.stringify(set));

    const before = await live();
    const { trial } = await json("/trials", send("POST", { claim: added.id, n: 2, branches: ["main", "arm"] }));
    const view = await until(async () => {
      const v = await json(`/trials/${trial.id}`);
      return v["status"] === "done" ? v : undefined;
    }, "the trial's end", 60_000);
    await projectionsSettled(backend);
    // A check run on the branch's version would have failed all four.
    assert.deepEqual(view["arms"].map((a: any) => [a.branch, a.passed, a.judged]), [["main", 0, 2], ["arm", 2, 2]], JSON.stringify(view));
    const evidence = (await strut.claims!.evidenceFor(added.id, undefined, { includeSealed: true })).map((e) => [e.source?.context?.branch ?? "main", e.source?.context?.checkVersion]);
    assert.deepEqual([...new Set(evidence.map((e) => e[1]))], [`check/loud@${await stepHash("check/loud", "v1")}`], "the check's live version, on both arms");

    // A compare reads each side at the version it runs.
    for (const { kind, id } of about) {
      const { claims: rows } = await json(`/branches/arm/compare?${kind}=${encodeURIComponent(kind === "workflow" ? "child" : "say/word")}`);
      const row = rows.find((c: any) => c.id === id);
      const of = (v: string) => (kind === "workflow" ? hashOf("child", v) : stepHash("say/word", v));
      assert.deepEqual([row.main.version, row.main.count.passed, row.main.count.judged], [await of("v1"), 0, 2], JSON.stringify(row));
      assert.deepEqual([row.branch.version, row.branch.count.passed, row.branch.count.judged, row.branch.status], [await of("v2"), 2, 2, "supported"], JSON.stringify(row));
    }

    const runs = await Promise.all((await store.listRuns("top")).map(async (id) => ({ start: (await store.getRunStart("top", id))!, output: (await store.getRunSummary("top", id))!.output, events: await store.getRunEvents("top", id) })));
    for (const [side, from, word, v] of [[undefined, "one", "plain", "v1"], ["arm", "two", "LOUD", "v2"]] as const) {
      const mine = runs.filter((r) => r.start.branch === side && r.start.trial);
      assert.equal(mine.length, 2);
      const [child, say] = [await hashOf("child", v), await stepHash("say/word", v)];
      for (const r of mine) {
        assert.deepEqual(r.output, { from, word });
        assert.deepEqual(r.start.stepHashes, { "say/word": say }, "the versions in force, at the launch");
        assert.deepEqual(startAt(r.events, "top/kid").subflow, { workflow: "child", hash: child });
        assert.deepEqual(startAt(r.events, "top/kid/say").stepVersion, side ? { version: "v2", hash: say } : undefined, "an ordinary run's step says none, as before");
        // What a check of the child or the step would be told ran.
        const ran = Object.fromEntries(subjectsOfRun("top", r.events).map((s) => [s.path, s.version]));
        assert.equal(ran["top/kid"], child);
        assert.equal(ran["top/kid/say"], say);
        assert.equal(ran["top"], await hashOf("top", "v1"), "the branch names no version of it");
      }
    }
    assert.equal(await live(), before, "nothing live changed");
    assert.deepEqual((await launch("top")).output, { from: "one", word: "plain" }, "an ordinary run after it");
  });

  it("whichever way a run on the branch reaches one it gets the branch's: its own workflow, by HTTP, in code, or started by a run; a loop's body; a single step", async () => {
    const two = { from: "two", word: "LOUD" };
    const root = await launch("child", "next");
    assert.deepEqual(root.output, two);
    assert.equal(root.events[0]!.workflowHash, await hashOf("child", "v2"));
    assert.deepEqual((await strut.run("child", {}, { branch: "next" })).output, two);
    assert.deepEqual((await launch("child")).output, { from: "one", word: "plain" });

    await publishFlow("starts", [
      "steps:",
      "  - id: meta", "    type: meta/run-workflow", "    config: { name: child }",
      "  - id: run", "    type: run/launch", "    config: { workflow: child, input: {} }",
      "  - id: info", "    type: run/workflow", "    config: { workflow: child }",
      "  - id: single", "    type: meta/run-step", "    config: { type: say/word }",
      "  - id: each", "    type: foreach", "    config: { items: [1, 2], body: { type: say/word, config: {} } }",
      "  - id: out", "    type: pack",
      '    config: { meta: "{{ meta.output }}", run: "{{ run.runId }}", info: "{{ info.activeVersion }}", single: "{{ single.output.word }}", each: "{{ each }}" }',
    ]);
    for (const [side, v, from, word] of [["next", "v2", "two", "LOUD"], [undefined, "v1", "one", "plain"]] as const) {
      const { output, events } = await launch("starts", side);
      assert.deepEqual(output.meta, { from, word }, "meta/run-workflow");
      assert.equal(output.info, v, "run/workflow describes the version run/launch would start");
      assert.equal(output.single, word, "meta/run-step");
      assert.deepEqual(output.each, [{ word }, { word }], "a foreach's body");
      assert.deepEqual((await ended("child", output.run)).output, { from, word }, "run/launch");
      assert.equal((await store.getRunStart("child", output.run))!.workflowHash, await hashOf("child", v));
      const each = events.filter((e) => e.type === "step.start" && e.path.startsWith("starts/each") && e.stepType === "say/word");
      assert.deepEqual(each.map((e) => e.stepVersion?.version), side ? ["v2", "v2"] : [undefined, undefined]);
    }
  });

  it("sealed on either side is sealed on the branch: the live version's seal holds where the branch names an open one, and the branch's own seal holds there", async () => {
    const seal = (code: string) => code.replace("description:", "sealed: true, description:");
    const [open, shut] = [one("say/word"), ["sealed: true", ...one("say/word")]];
    for (const [kind, sealed] of [["live", "v1"], ["next", "v2"]] as const) {
      const [step, flow] = [`grade/${kind}`, `graded-${kind}`];
      const code = (v: string) => (v === sealed ? seal(saying(step, v)) : saying(step, v));
      await twoSteps(step, code("v1"), code("v2"));
      await twoFlows(flow, sealed === "v1" ? shut : open, sealed === "v2" ? shut : open);
      await branch(`seals-${kind}`, { workflows: { [flow]: "v2" }, steps: { [step]: "v2" } });
      // A run of the live version, as a person starts one: what a sealed workflow's log keeps from a model.
      const { runId } = await launch(flow);
      const doors: Array<[string, object]> = [
        ["run/list", { workflow: flow }],
        ["run/get", { workflow: flow, runId }],
        ["run/events", { workflow: flow, runId }],
        ["run/workflow", { workflow: flow }],
        ["run/launch", { workflow: flow, input: {} }],
        ["meta/run-workflow", { name: flow }],
        ["meta/run-step", { type: step }],
      ];
      const opened: string[] = [];
      for (const [type, config] of doors) {
        const name = `tries-${kind}-${type.replace("/", "-")}`;
        await publishFlow(name, one(type, config));
        for (const side of [undefined, `seals-${kind}`]) {
          const { runId } = await json(`/workflows/${name}/run`, send("POST", { input: {}, ...(side ? { branch: side } : {}) }));
          const { output, error } = await ended(name, runId);
          if (!/is sealed/.test(JSON.stringify([output, error?.message]))) opened.push(`${type} on ${side ?? "main"}`);
        }
      }
      // On main only the live version's seal counts, as before.
      assert.deepEqual(opened, sealed === "v1" ? [] : doors.map(([type]) => `${type} on main`), kind);
    }
  });

  it("a step an agent is granted is the branch's; one its workflow pins keeps the pin; one it only does on a person's yes is the branch's when they say it", async () => {
    await publishFlow("asks", one("agent", { system: "Answer.", prompt: "USE say_word", agentTools: ["say/word"] }));
    await publishFlow("asks-pinned", one("agent", { system: "Answer.", prompt: "USE say_word_v1", agentTools: ["say/word@v1"] }));
    // On the branch first: main's registry has not resolved the pin yet, and its view must.
    assert.match(JSON.stringify((await launch("asks-pinned", "next")).output), /plain/);
    assert.match(JSON.stringify((await launch("asks", "next")).output), /LOUD/);
    assert.match(JSON.stringify((await launch("asks")).output), /plain/);

    await publishFlow("proposes", one("agent", { system: "Answer.", prompt: "USE say_word", agentTools: ["say/word"], approve: ["say/word"] }));
    for (const [side, word] of [["next", "LOUD"], [undefined, "plain"]] as const) {
      const { runId } = await json("/workflows/proposes/run", send("POST", { input: {}, ...(side ? { branch: side } : {}) }));
      const card = await until(async () => (await json("/proposals")).proposals.find((p: any) => p.by.runId === runId), "the card");
      const decided = await json(`/proposals/${card.id}/decide`, send("POST", { action: "accept" }));
      assert.deepEqual([decided["status"], decided["result"].output], ["applied", { word }], JSON.stringify(decided));
    }
  });

  it("a version the workflow or the launch names is kept: a pinned step, a subflow's version, a run of one version", async () => {
    await publishFlow("pins", [
      "steps:",
      "  - id: say", "    type: say/word@v1",
      "  - id: kid", "    type: subflow", "    config: { workflow: child, version: v1 }",
      "  - id: out", "    type: pack", '    config: { say: "{{ say.word }}", kid: "{{ kid.from }}" }',
    ]);
    const { output, events } = await launch("pins", "next");
    assert.deepEqual(output, { say: "plain", kid: "one" });
    assert.deepEqual(startAt(events, "pins/say").stepVersion, { version: "v1", hash: await stepHash("say/word", "v1") });
    assert.deepEqual(startAt(events, "pins/kid").subflow, { workflow: "child", version: "v1", hash: await hashOf("child", "v1") });
    assert.equal(startAt(events, "pins/kid/say").stepVersion?.version, "v2", "the pinned workflow's own step is unpinned: the branch's");
    const v1 = await launch("child", "next", "/workflows/child/v1/run");
    assert.deepEqual(v1.output, { from: "one", word: "LOUD" });
    assert.equal(v1.events[0]!.workflowHash, await hashOf("child", "v1"));
    assert.deepEqual((await strut.run("child", {}, { branch: "next", version: "v1" })).output, { from: "one", word: "LOUD" });
  });

  it("a run that waits keeps its versions, whatever goes live meanwhile", async () => {
    await publishStep("wait/for", `import { z, defineStep } from "strut";\nexport default defineStep({ type: "wait/for", input: z.object({ key: z.string() }), output: z.any(), async run({ key }, ctx) { const at = "ans:" + key; const got = globalThis.__branchVersionAnswers; return got.has(at) ? got.get(at) : ctx.park(at); } });\n`);
    await twoSteps("late/word", saying("late/word", "plain"), saying("late/word", "LOUD"));
    const go = `go-${tb.name}`;
    const waits = (from: string, last = "after") => ["steps:", "  - id: before", "    type: late/word", "  - id: wait", "    type: wait/for", `    config: { key: ${go} }`, `  - id: ${last}`, "    type: late/word", "  - id: out", "    type: pack", `    config: { from: ${from}, before: "{{ before.word }}", after: "{{ ${last}.word }}" }`];
    await twoFlows("late", waits("one"), waits("two", "last"));
    await publishFlow("late-top", ["steps:", "  - id: kid", "    type: subflow", "    config: { workflow: late }"]);
    await branch("later", { workflows: { late: "v2" }, steps: { "late/word": "v2" } });
    const waiting = await Promise.all(["late", "late-top"].map(async (w) => {
      const { runId } = await json(`/workflows/${w}/run`, send("POST", { input: {}, branch: "later" }));
      await ended(w, runId, "waiting");
      return [w, runId as string] as const;
    }));
    await publishStep("late/word", saying("late/word", "newest"));
    await publishFlow("late", waits("three"));
    answers.set(`ans:${go}`, "now");
    for (const [w, runId] of waiting) {
      waker.wake(w, runId);
      const { output } = await ended(w, runId, "success");
      assert.deepEqual(output, { from: "two", before: "LOUD", after: "LOUD" }, w);
      const resumed = (await store.getRunEvents(w, runId)).find((e) => e.type === "run.resumed")!;
      assert.equal(resumed.stepHashes!["late/word"], await stepHash("late/word", "v2"));
    }
    // Run again by hand: from a step only the branch's version of the subflow has, and on "active".
    for (const [i, body] of [[1, { from: "late-top/kid/last" }], [0, { from: "late/last", version: "active" }]] as const) {
      const [w, runId] = waiting[i]!;
      const ends = async () => (await store.getRunEvents(w, runId)).filter((e) => e.type === "run.end").length;
      const was = await ends();
      await json(`/workflows/${w}/runs/${runId}/resume`, send("POST", body));
      await until(async () => ((await ends()) > was ? true : undefined), "the next end");
      assert.deepEqual((await store.getRunSummary(w, runId))!.output, { from: "two", before: "LOUD", after: "LOUD" }, w);
    }
    assert.deepEqual((await launch("late")).output, { from: "three", before: "newest", after: "newest" }, "main is on what is live");
  });

  it("a job a turn on the branch starts, and the turn that reports it, run the branch's versions of their workflows", async () => {
    const job = (text: string) => ["steps:", "  - id: say", "    type: say/word", "  - id: result", "    type: pack", `    config: { text: "${text} {{ say.word }}", artifacts: [] }`];
    await twoFlows("job", job("one"), job("two"));
    const meta = (await strut.workspace.getWorkflowMetadata(ORCHESTRATOR_WORKFLOW))!;
    const yaml = await strut.workspace.getWorkflowSource(ORCHESTRATOR_WORKFLOW, meta.active);
    const { version } = await strut.workspace.publishWorkflowByContent(ORCHESTRATOR_WORKFLOW, yaml.replace(/^steps:\n/m, "steps:\n  - id: marked\n    type: pack\n    config: { on: branch }\n"));
    await json(`/workflows/${ORCHESTRATOR_WORKFLOW}/active`, send("PUT", { version: meta.active }));
    await branch("team", { workflows: { job: "v2", [ORCHESTRATOR_WORKFLOW]: version }, steps: { "say/word": "v2" } });
    const { runId: turn } = await json(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, send("POST", { input: { prompt: "DO THIS", session: "c-1" }, wake: true, branch: "team" }));
    assert.equal((await ended(ORCHESTRATOR_WORKFLOW, turn)).status, "success");
    const jobRun = await until(async () => (await store.listRuns("job"))[0], "the job's run");
    assert.equal(((await ended("job", jobRun, "success")).output as any).text, "two LOUD");
    const wake = await until(async () => (await store.listRuns(ORCHESTRATOR_WORKFLOW)).find((id) => id !== turn), "the wake turn");
    assert.equal((await ended(ORCHESTRATOR_WORKFLOW, wake)).status, "success");
    for (const id of [turn, wake]) {
      assert.equal((await store.getRunStart(ORCHESTRATOR_WORKFLOW, id))!.workflowHash, await hashOf(ORCHESTRATOR_WORKFLOW, version));
      assert.ok(startAt(await store.getRunEvents(ORCHESTRATOR_WORKFLOW, id), `${ORCHESTRATOR_WORKFLOW}/marked`), "it ran what its hash says");
    }
  });

  it("a version gone when a run needs it fails that run, saying which; the live one never stands in", async () => {
    await twoSteps("gone/word", saying("gone/word", "plain"), saying("gone/word", "LOUD"));
    await twoFlows("gone-child", one("gone/word"), [...one("gone/word"), "# two"]);
    await publishFlow("gone-top", ["steps:", "  - id: kid", "    type: subflow", "    config: { workflow: gone-child }"]);
    await branch("lost-flow", { workflows: { "gone-child": "v2" } });
    await branch("lost-step", { steps: { "gone/word": "v2" } });
    assert.deepEqual((await launch("gone-top", "lost-flow")).output, { word: "plain" });
    // Taken away, and made again: v1 is there and live, v2 is not.
    await strut.workspace.deleteWorkflow("gone-child");
    await publishFlow("gone-child", one("gone/word"));
    assert.equal((await json("/steps/gone/word", { method: "DELETE" }))["ok"], true);
    await publishStep("gone/word", saying("gone/word", "plain"));

    const fails = (side: string) => launch("gone-top", side, undefined, "error");
    const flow = await fails("lost-flow");
    assert.match(flow.error!.message, /branch_version: Concept branch "lost-flow" names version v2 of the workflow "gone-child", which this strut server cannot run/);
    const root = await res("/workflows/gone-child/run", send("POST", { input: {}, branch: "lost-flow" }));
    assert.equal(root.status, 404);
    assert.match(await root.text(), /branch_version: .*version v2 of the workflow/);
    const step = await fails("lost-step");
    assert.match(step.error!.message, /branch_version: Concept branch "lost-step" names version v2 of the step \\?"gone\/word\\?"/);
    assert.deepEqual((await launch("gone-top")).output, { word: "plain" }, "main is untouched");
  });

  it("a branch is refused when what it names is not there to run, or has no versions; its params are read off the version it names", async () => {
    const refused = async (versions: unknown, why: RegExp, more: object = {}) => {
      const r = await res("/branches", send("POST", { name: "bad", from: "empty", versions, ...more }));
      assert.equal(r.status, 400, JSON.stringify(versions));
      assert.match(((await r.json()) as { error: string }).error, why);
    };
    await refused({ workflows: { nope: "v1" } }, /the workflow "nope", which is not here/);
    await refused({ workflows: { child: "v9" } }, /v9 of the workflow "child", which has no such version \(it has v1, v2\)/);
    await refused({ workflows: { child: "../top/v1" } }, /no such version/);
    await refused({ steps: { "say/word": "v9" } }, /v9 of the step "say\/word": .*not found/i);
    await refused({ steps: { "nope/word": "v1" } }, /the step "nope\/word": .*not found/i);
    await refused({ steps: { http: "v1" } }, /"http" is a core step, which has no versions/);
    await refused({ steps: { "run/launch": "v1" } }, /"run\/launch" is a lib step, which has no versions/);
    for (const versions of [[], "v2", { workflows: "v2" }, { steps: { "say/word": 2 } }, { pages: { Tone: "v2" } }]) await refused(versions, /versions is \{/);

    const holds = (tools: string) => ["params:", `  tools: [${tools}]`, ...one("agent", { prompt: "hi", agentTools: "{{ params.tools }}" })];
    await twoFlows("holds", holds("say/word"), holds("say/word, http"));
    const params = { holds: { tools: ["http"] } };
    await refused(undefined, /may not widen/, { params });
    assert.deepEqual((await branch("holds-two", { workflows: { holds: "v2" } }, { params })).params, params);

    assert.equal((await json("/branches")).branches.find((b: any) => b.name === "bad"), undefined, "none was made");
    assert.equal((await branch("nothing", { workflows: {}, steps: {} })).versions, undefined);
    assert.deepEqual((await json("/branches")).branches.find((b: any) => b.name === "next").versions, { workflows: { child: "v2" }, steps: { "say/word": "v2" } });
  });

  it("what does not carry them refuses: a merge, and a trial whose case starts fresh, before anything runs", async () => {
    for (const body of [{}, { dryRun: true }]) {
      const r = await res("/branches/next/merge", send("POST", body));
      assert.equal(r.status, 409);
      assert.match(((await r.json()) as { error: string }).error, /names other versions \(child v2, say\/word v2\).*nothing was merged/);
    }
    assert.ok((await json("/branches")).branches.some((b: any) => b.name === "next"), "the branch is kept");

    const { buildClaimsAuthoring } = await import("../claims-authoring.js");
    const claims = buildClaimsAuthoring({ graph: backend, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
    const added = await claims.addClaim({ subjects: [{ kind: "workflow", name: "child" }], text: "It speaks", checks: [{ type: "exec", config: { cmd: "true" }, policy: "manual" }] }, { publisher: "ada", scoped: false });
    assert.ok("ok" in added, JSON.stringify(added));
    const { trials } = strut.services as unknown as { trials: import("../trials.js").TrialsCapability };
    const set = await trials.setCases({ claim: added.id, cases: [{ workflow: "child", input: {} }, { workflow: "child", input: {}, start: { packages: [] } }] });
    assert.ok(!("error" in set), JSON.stringify(set));
    const [runs, kept] = [(await store.listRuns("child")).length, (await json("/trials")).trials.length];
    const r = await res("/trials", send("POST", { claim: added.id, n: 1, branches: ["main", "next"] }));
    assert.equal(r.status, 400);
    assert.match(((await r.json()) as { error: string }).error, /nothing was run: the branch "next" names other versions.*starts fresh/);
    assert.deepEqual([(await store.listRuns("child")).length, (await json("/trials")).trials.length], [runs, kept], "no sample ran, and no trial is kept");
  });

  it("a run on main reads no branch", async () => {
    const { branches } = strut.services as unknown as { branches: BranchesCapability };
    const { get, list } = branches;
    let reads = 0;
    Object.assign(branches, { get: (n: string) => (reads++, get(n)), list: () => (reads++, list()) });
    try {
      await launch("top");
      assert.equal(reads, 0);
      await launch("top", "next");
      assert.ok(reads > 0);
    } finally {
      Object.assign(branches, { get, list });
    }
  });
});
