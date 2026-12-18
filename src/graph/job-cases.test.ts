/**
 * A PAST JOB AS A TEST CASE (src/job-case.ts, plans/job-evals.md item 3),
 * end to end on a graph workspace, with the seeded orchestrator and a
 * stand-in model. A person's message starts a job that checks out a
 * repository, pushes a branch and delivers a pull request and a file. That
 * job becomes a case: its first message, its cut, the repository's commit
 * then, its cost and time, and its marks. A trial of the case replays it in
 * a clean room as a new person, cut where the message arrived; the replay's
 * own job checks out the repository as it was then. A replay whose job names
 * the original's pull request is contaminated and gets no verdict. OFFLINE:
 * no provider, no forge.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { GraphBackend } from "./backend.js";
import { projectionsSettled } from "./projector.js";
import { testBackends } from "./test-util.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { createStrut, type Strut } from "../createStrut.js";
import { defineStep, type StepContext } from "../core.js";
import { jobRoot, readJobRecord } from "../jobs.js";
import { ORCHESTRATOR_PAGE } from "../orchestrator-seed.js";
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

const GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
function sh(args: string[], cwd: string, date?: string): string {
  const env = date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env;
  const r = spawnSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const MESSAGE = "Build me a tracker for the team";
const ORIGINAL_BRANCH = "feature/original-tracker";
const ORIGINAL_PR = "https://github.com/acme/tracker/pull/42";

for (const tb of testBackends()) describe(`a past job as a test case, on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let provider: http.Server;
  let dir = "";
  let store: RunStore;
  const struts: Strut[] = [];
  /** The replay's job names the original's pull request. */
  let mention = false;
  /** What each job's checkout got: its commit. */
  const checkedOut: Array<{ job?: string; sample?: string; sha: string }> = [];
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "STRUT_API_KEY", "AI_SDK_LOG_WARNINGS"];
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

  before(async () => {
    let n = 0;
    provider = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const body = JSON.parse(raw) as { system?: unknown; messages: Array<{ role: string; content: unknown }> };
        const say = (name: string, input: unknown) => res.end(toolUse(`toolu_${++n}`, name, input));
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (JSON.stringify(body.system ?? "").includes("You judge whether a piece of work did what a rule says")) return say("final_answer", { supports: true, content: "it built the tracker" });
        const last = body.messages.at(-1) as { content?: unknown } | undefined;
        const users = JSON.stringify(body.messages.filter((m) => m.role === "user").at(-1));
        const answered = Array.isArray(last?.content) && (last.content.at(-1) as { type?: string } | undefined)?.type === "tool_result";
        if (users.includes("<<<job reply")) return say("final_answer", { text: "Your tracker is built.", artifacts: [] });
        if (answered || !users.includes("tracker")) return say("final_answer", { text: "On it.", artifacts: [] });
        say("job_start", { prompt: "Build a tracker app", title: "Tracker" });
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
    dir = join(tmpdir(), `strut-job-cases-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    store = new MemoryRunStore();
    mention = false;
    checkedOut.length = 0;
  });
  afterEach(async () => {
    await projectionsSettled(backend);
    for (const s of struts.splice(0)) await s.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** The job's work, with no model: a change staged in its checkout, on a
   *  branch of its own (the original's, or a replay's). */
  const work = defineStep({
    type: "test/work",
    input: z.object({ path: z.string(), sha: z.string() }),
    output: z.any(),
    async run(cfg, ctx: StepContext) {
      checkedOut.push({ ...(ctx.job ? { job: ctx.job } : {}), ...(ctx.trial?.sample ? { sample: ctx.trial.sample.sample } : {}), sha: cfg.sha });
      await writeFile(join(cfg.path, "TRACKER.md"), "# Tracker\n");
      sh(["add", "-A"], cfg.path);
      return { branch: ctx.trial?.sample ? "feature/replay-tracker" : ORIGINAL_BRANCH };
    },
  });
  /** What the job delivers: the original a pull request and a file; a
   *  replay its file, and, told to, a word on the original's pull request. */
  const report = defineStep({
    type: "test/report",
    input: z.object({ dir: z.string() }),
    output: z.any(),
    async run(cfg, ctx: StepContext) {
      await writeFile(join(cfg.dir, "notes.md"), "# Notes\n");
      if (!ctx.trial?.sample) return { text: "Built the tracker.", artifacts: [{ title: "Tracker PR", kind: "pull_request", url: ORIGINAL_PR }, { title: "Notes", path: "notes.md" }] };
      return { text: mention ? "Built the tracker, as acme/tracker#42 did." : "Built the tracker.", artifacts: [{ title: "Notes", path: "notes.md" }] };
    },
  });

  const boot = async (): Promise<Strut> => {
    const strut = await createStrut({
      workspace: new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") }),
      store,
      registry: await createRegistry([work, report]),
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
  /** The trial's batch once its samples are all run. */
  const finished = async (strut: Strut, batch: string, ms = 120_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await trialsOf(strut).checks(ORCHESTRATOR_PAGE);
      if (!v?.running.some((b) => b.id === batch)) return;
      if (Date.now() > end) throw new Error(`the trial ${batch} never finished: ${JSON.stringify(v?.running)}`);
      await sleep(50);
    }
  };

  it("a past job becomes a case with its first message, cut, commit, cost and marks; its replay is cut there as a new person, and one whose job names a mark is contaminated", async () => {
    const strut = await boot();

    // The repository: a commit before the request.
    const origin = join(dir, "origin");
    await mkdir(origin, { recursive: true });
    sh(["init", "-q", "-b", "main"], origin);
    await writeFile(join(origin, "README.md"), "# before\n");
    sh(["add", "-A"], origin);
    sh(["commit", "-q", "-m", "before the request"], origin, "2020-01-01T00:00:00Z");
    const before = sh(["rev-parse", "HEAD"], origin);
    await strut.workspace.publishWorkflow("job", "v1", {
      steps: [
        { id: "dir", type: "job/dir", config: {} },
        { id: "co", type: "git/checkout", config: { repo: `file://${origin}`, workdir: "{{ $job }}" } },
        { id: "work", type: "test/work", config: { path: "{{ co.path }}", sha: "{{ co.sha }}" } },
        { id: "push", type: "git/push", config: { path: "{{ co.path }}", branch: "{{ work.branch }}", message: "A tracker" } },
        { id: "report", type: "test/report", config: { dir: "{{ dir.path }}" } },
      ],
    });

    // The person's message: a turn of a conversation, which starts the job.
    const res = await strut.app.request("/workflows/orchestrator/run", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-actor": "alice" },
      body: JSON.stringify({ input: { prompt: MESSAGE, session: "alice-tracker" } }),
    });
    const launched = (await res.json()) as { runId: string };
    assert.equal(res.status, 202, JSON.stringify(launched));
    const turn = launched.runId;
    let job = "";
    for (let i = 0; i < 3000 && !job; i++) {
      const rec = (await strut.services.jobs!.list({})).jobs.find((j) => !j.job.startsWith("trial-"));
      const runs = rec ? (await readJobRecord(jobRoot(dir, rec.job)))?.runs ?? [] : [];
      const sums = await Promise.all(runs.map((r) => store.getRunSummary(r.workflow, r.runId)));
      if (rec && runs.length && sums.every((s) => s && s.status !== "waiting")) job = rec.job;
      else await sleep(20);
    }
    assert.ok(job, "the original job ran");
    const jobRun = (await readJobRecord(jobRoot(dir, job)))!.runs![0]!;
    assert.equal((await store.getRunSummary(jobRun.workflow, jobRun.runId))?.status, "success", JSON.stringify(await store.getRunSummary(jobRun.workflow, jobRun.runId)));
    const turnStart = (await store.getRunEvents("orchestrator", turn)).find((e) => e.type === "run.start")!;

    // After it, main moves on.
    sh(["commit", "-q", "--allow-empty", "-m", "after the request"], origin, new Date(Date.now() + 3600_000).toISOString());

    // The check, and the job as its case.
    const trials = trialsOf(strut);
    const check = ok(await trials.addCheck({ concept: ORCHESTRATOR_PAGE, text: "It builds what the person asked for" }, asAdmin()));
    const set = ok(await trials.setCases({ claim: check.id, fromJob: job }));
    assert.equal(set.cases.length, 1);
    const c = set.cases[0]!;
    assert.equal(c.workflow, "orchestrator");
    assert.deepEqual(c.input, { prompt: MESSAGE }, "the first message, without its session");
    const source = c.source!;
    assert.ok(source, "the case records where it came from");
    assert.equal(source.job, job);
    assert.equal(source.cut, turnStart.ts, "cut where the message arrived");
    assert.deepEqual(source.repos, [{ url: `file://${origin}`, commit: before }], "the repository at the cut");
    assert.equal(typeof source.original.costUsd, "number");
    assert.ok(typeof source.original.ms === "number" && source.original.ms > 0, JSON.stringify(source.original));
    assert.deepEqual(source.original.deliverables, [ORIGINAL_PR, "notes.md"]);
    for (const m of [job, ORIGINAL_BRANCH, ORIGINAL_PR, "acme/tracker#42", join(jobRoot(dir, job), "notes.md")]) assert.ok(source.marks.includes(m), `marks ${m}: ${JSON.stringify(source.marks)}`);
    assert.ok(!source.marks.some((m) => m.includes(MESSAGE)), "nothing from the request");
    // Read back as listed: the case keeps its source, and a second add is the same case.
    const listed = (await trials.checks(ORCHESTRATOR_PAGE))!.checks.find((x) => x.id === check.id)!;
    assert.deepEqual(listed.cases, set.cases);
    assert.equal(ok(await trials.setCases({ claim: check.id, fromJob: job })).cases.length, 1);

    // A clean replay: cut there, its marks, a new person; its job checks out
    // the repository as it was at the cut, and it is judged.
    const clean = ok(await trials.trial({ claim: check.id, n: 1, by: "alice" })).batch;
    await finished(strut, clean.id);
    const after1 = (await trials.checks(ORCHESTRATOR_PAGE))!;
    const cleanRuns = after1.checks.find((x) => x.id === check.id)!.samples.filter((s) => s.case === c.id);
    assert.equal(cleanRuns.length, 1, `judged: ${JSON.stringify(after1.running)} ${JSON.stringify(clean)}`);
    const replayStart = await store.getRunStart("orchestrator", cleanRuns[0]!.run);
    const scope = replayStart?.trial?.sample;
    assert.ok(scope, "the replay ran in a clean room");
    assert.equal(scope.cut, source.cut);
    assert.deepEqual(scope.source, { job, marks: source.marks });
    assert.match(scope.person, /^replay-/);
    assert.equal(replayStart?.actor, scope.person, "as a new person");
    assert.equal(replayStart?.principal, "alice", "with the starter's rights");
    assert.deepEqual(replayStart?.input, { prompt: MESSAGE });
    const replayed = checkedOut.filter((x) => x.sample === scope.sample);
    assert.equal(replayed.length, 1, JSON.stringify(checkedOut));
    assert.equal(replayed[0]!.sha, before, "its job's checkout is the repository at the cut");

    // A replay whose job names the original's pull request: contaminated, no verdict.
    mention = true;
    const leaky = ok(await trials.trial({ claim: check.id, n: 1, by: "alice" })).batch;
    await finished(strut, leaky.id);
    const after2 = (await trials.checks(ORCHESTRATOR_PAGE))!;
    assert.equal(after2.checks.find((x) => x.id === check.id)!.samples.filter((s) => s.case === c.id).length, 1, "no verdict for the contaminated replay");
    const contaminated = after2.problem ?? "";
    assert.match(contaminated, /contaminated/, `the batch says so: ${contaminated}`);
    assert.match(contaminated, /acme\/tracker#42/);
    assert.equal(checkedOut.filter((x) => x.sample && x.sample !== scope.sample).length, 1, "the leak was in its child job");
  });
});
