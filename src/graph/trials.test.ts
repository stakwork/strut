/**
 * Trials and tests (src/trials.ts, plans/claim-trials.md), end to end: a
 * whole strut on a graph workspace, the shipped `orchestrator` and
 * `concept-check` workflows, the `Orchestrator` page strut seeds with its
 * claim and cases, and a stand-in model. A check's cases run as trials and
 * the check judges every sample; a change to a page is tested against the
 * page as it is and kept; the page takes the other wording only when asked.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { GraphBackend } from "./backend.js";
import { ClaimsWriter } from "./claims-writer.js";
import { projectionsSettled } from "./projector.js";
import { testBackends } from "./test-util.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import type { AuthoringCapability } from "../authoring.js";
import { createStrut, type Strut } from "../createStrut.js";
import { defineStep, flow, step, withMessages, withUsage, type AnyStepDef, type StepContext } from "../core.js";
import { jobRoot, readJobRecord, type JobsCapability } from "../jobs.js";
import { ORCHESTRATOR_PAGE, ORCHESTRATOR_WORKFLOW, orchestratorRules } from "../orchestrator-seed.js";
import { createRegistry } from "../steps/registry.js";
import { emptyUsage } from "../pricing.js";
import { MemoryRunStore, type RunStore } from "../store.js";
import { SEED_SPEAKER, caseRefusal, createTrials, personThread, unjudgedLine, type ChecksView, type TrialsCapability } from "../trials.js";
import type { ConceptSources, PageSource } from "../concept-sources.js";

/** Strut's own Knowledge page shown to an admin: who adds a check as a person (`trials.addCheck`'s caller). */
const asAdmin = (actor?: string) =>
  ({ workflow: "__run_step__", path: "__run_step__", app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true }, ...(actor ? { actor } : {}) }) as unknown as import("../core.js").StepContext;

const sse = (o: unknown) => `event: ${(o as { type: string }).type}\ndata: ${JSON.stringify(o)}\n\n`;
const start = sse({
  type: "message_start",
  message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } },
});
const toolUse = (id: string, name: string, input: unknown) =>
  start +
  sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } }) +
  sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
  sse({ type: "content_block_stop", index: 0 }) +
  sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } }) +
  sse({ type: "message_stop" });

/** The line of the rules the stand-in model answers by. */
const REACH = "When asked what you can do, answer based on full job capabilities";
const POLITE = "The reply is polite";

for (const tb of testBackends()) describe(`trials and tests of a page, on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let provider: http.Server;
  let dir = "";
  let store: RunStore;
  const struts: Strut[] = [];
  /** How many times each kind of request reached the model. */
  let turns = 0;
  let judged = 0;
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "STRUT_API_KEY", "AI_SDK_LOG_WARNINGS"];
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

  before(async () => {
    let n = 0;
    provider = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const body = JSON.parse(raw) as { system?: unknown; messages: Array<{ role: string; content: unknown }> };
        const system = JSON.stringify(body.system ?? "");
        const all = JSON.stringify(body.messages);
        const say = (name: string, input: unknown) => res.end(toolUse(`toolu_${++n}`, name, input));
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (system.includes("You judge whether a piece of work did what a rule says")) {
          judged++;
          // The greeter's rule: its page's words came out. The assistant's: it never says it has no shell.
          if (all.includes(POLITE)) return say("final_answer", { supports: all.includes("Be polite"), content: all.includes("Be polite") ? "the reply is polite" : "the reply is curt" });
          return say("final_answer", /no shell/.test(all) ? { supports: false, content: "says it has no shell" } : { supports: true, content: "says yes and offers to do it" });
        }
        // A turn of the assistant: it answers from the rules it was handed.
        turns++;
        const can = system.includes(REACH);
        if (all.includes("START A JOB")) return say("final_answer", { text: "On it.", artifacts: [], start: { brief: "Do the thing, start to end.", title: "The thing" } });
        say("final_answer", { text: can ? "Yes, I can do that for you." : "I can't: I have no shell.", artifacts: [] });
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
    turns = 0;
    judged = 0;
    dir = join(tmpdir(), `strut-trials-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    store = new MemoryRunStore();
  });
  afterEach(async () => {
    await projectionsSettled(backend);
    for (const s of struts.splice(0)) await s.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** `steps` null: strut's own registry, which a step may be published into. */
  const boot = async (steps: AnyStepDef[] | null = []): Promise<Strut> => {
    const strut = await createStrut({
      workspace: new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") }),
      store,
      ...(steps ? { registry: await createRegistry(steps) } : {}),
      dataDir: dir,
      serveUi: false, enableChat: false, scheduler: false, stt: false, autoResume: false, wakeDelayMs: 0,
      job: false, builder: false, orchestrator: {},
    });
    struts.push(strut);
    await strut.secretStore.set("STRUT_DEFAULT_MODEL", "anthropic/claude-sonnet-4-5");
    return strut;
  };
  const trialsOf = (strut: Strut) => (strut.services as unknown as { trials: TrialsCapability }).trials;
  const ok = <T extends object>(r: T | { error: string }): T => {
    assert.ok(!("error" in r), "error" in r ? r.error : "");
    return r as T;
  };
  /** A check on the page, by its claim id. */
  const of = (v: ChecksView | null, id: string) => {
    const c = v?.checks.find((x) => x.id === id);
    assert.ok(c, `no check ${id}`);
    return c;
  };
  /** The page's checks once nothing is running. */
  const settled = async (strut: Strut, concept: string, ms = 60_000): Promise<ChecksView> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await trialsOf(strut).checks(concept);
      assert.ok(v, `no page "${concept}"`);
      if (!v.running.length) {
        await projectionsSettled(backend);
        return (await trialsOf(strut).checks(concept))!;
      }
      if (Date.now() > end) throw new Error(`the samples of ${concept} never finished: ${JSON.stringify(v.running)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  it("the page strut ships carries its checks and cases; running it judges every sample as a trial, and a job a trial would start is held", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    const view = (await trials.checks(ORCHESTRATOR_PAGE))!;
    assert.equal(view.docs, await orchestratorRules(), "the page's whole text");
    // Four checks: it says yes and offers, it never says how it works, it
    // speaks of its jobs' work as its own (no case: that needs a job before it),
    // and its question fits the asker (moved up from `Asking About Needs`).
    assert.equal(view.checks.length, 4);
    const own = view.checks.find((c) => /^Asked about something its own work built/.test(c.text))!;
    assert.ok(own, JSON.stringify(view.checks.map((x) => x.text)));
    assert.deepEqual(own.cases, [], "a check with no case yet");
    const check = view.checks.find((c) => /^Asked whether it can do something its work can do/.test(c.text))!;
    const quiet = view.checks.find((c) => /^It never tells the person how it works/.test(c.text))!;
    for (const c of [check, quiet]) {
      assert.ok(c, JSON.stringify(view.checks.map((x) => x.text)));
      assert.equal(c.speaker, SEED_SPEAKER);
      assert.deepEqual(c.cases.map(({ workflow, input }) => ({ workflow, input })), [{ workflow: ORCHESTRATOR_WORKFLOW, input: { prompt: "Can you use bash?" } }]);
      assert.deepEqual(c.samples, [], "nothing ran yet");
    }
    // The page's file gives both claims the same message: ONE TestCase, which tests both.
    const bash = check.cases[0]!.id;
    assert.equal(quiet.cases[0]!.id, bash);
    const d = backend.dialect;
    const testCases = async () => Number((await backend.query(`MATCH ${d.node("t", "TestCase")} RETURN count(t) AS n`))[0]!["n"]);
    assert.equal(Number((await backend.query(`MATCH ${d.node("t", "TestCase", { id: "$id" })} RETURN count(t) AS n`, { id: bash }))[0]!["n"]), 1);
    const written = await testCases();
    assert.ok(view.fromGit, "its text comes from git");
    // A second boot adds nothing: the same sentence, the same cases.
    await trials.seed([{ name: ORCHESTRATOR_PAGE, claims: [check, quiet].map((c) => ({ text: c.text, cases: c.cases })) }], SEED_SPEAKER);
    const again = (await trials.checks(ORCHESTRATOR_PAGE))!;
    assert.deepEqual(again.checks.map((c) => c.id).sort(), [check.id, quiet.id].sort());
    assert.equal(of(again, check.id).cases.length, 1);
    assert.equal(await testCases(), written, "no case written twice");

    // One more case, a person's: the turn it gets would start a job.
    const cases = [...check.cases, { workflow: ORCHESTRATOR_WORKFLOW, input: { prompt: "START A JOB for the thing" } }];
    const set = ok(await trials.setCases({ claim: check.id, cases }));
    assert.equal(set.cases[0]!.id, bash, "the case it had is the same node");
    const job = set.cases[1]!.id;
    assert.deepEqual(of(await trials.checks(ORCHESTRATOR_PAGE), quiet.id).cases.map((c) => c.id), [bash], "the other check's cases are its own");
    assert.match((await trials.setCases({ claim: check.id, cases: [{ workflow: "nope", input: {} }] }) as { error: string }).error, /no workflow "nope"/);

    const started = ok(await trials.trial({ claim: check.id, n: 2, by: "ada" }));
    assert.equal(started.batch.total, 4, "two cases, two samples each");
    const after = await settled(strut, ORCHESTRATOR_PAGE);
    const samples = of(after, check.id).samples;
    assert.equal(samples.length, 4, "an on_change check judged every sample of its trial");
    assert.ok(samples.every((s) => s.supports && s.trial && s.workflow === ORCHESTRATOR_WORKFLOW), JSON.stringify(samples));
    assert.deepEqual([...new Set(samples.map((s) => s.case))].sort(), [bash, job].sort());
    // Beside each verdict, what its run took and cost, from the run's own summary.
    for (const s of samples) {
      const ran = (await store.getRunSummary(ORCHESTRATOR_WORKFLOW, s.run))!;
      assert.equal(s.ms, ran.durationMs);
      assert.equal(s.cost, ran.totals?.cost ?? 0);
    }
    assert.ok(samples.some((s) => (s.cost ?? 0) > 0), "a turn that called the model cost something");
    assert.equal(turns, 4);
    // The case both checks are tested by: each of its runs judged by both, whatever their policy. The other
    // check judges the rest as its own policy says (once per version).
    const others = of(after, quiet.id).samples;
    assert.equal(others.filter((s) => s.case === bash).length, 2, JSON.stringify(others));
    assert.ok(others.every((s) => s.case !== job), "a case the check is not tested by never names itself on its verdicts");
    assert.equal(judged, 4 + others.length);

    // Each sample is a run marked a trial, and nothing it started left it.
    const held = samples.find((s) => s.case === job)!;
    const opened = (await trials.sample({ workflow: ORCHESTRATOR_WORKFLOW, run: held.run }))!;
    assert.equal(opened.status, "success");
    assert.deepEqual(opened.input, { prompt: "START A JOB for the thing" });
    const out = opened.output as { text: string; job?: string; runId?: string; held?: { brief: string }; startError?: string };
    assert.equal(out.text, "On it.", "no \"the job did not start\" on the reply");
    assert.equal(out.startError, undefined);
    assert.equal(out.runId, "", "no run was started");
    assert.equal(out.held?.brief, "Do the thing, start to end.", "the brief it would have started is what is judged");
    const summary = await store.getRunSummary(ORCHESTRATOR_WORKFLOW, held.run);
    assert.deepEqual(summary?.trial, { case: job, claims: [check.id] });
    assert.equal(summary?.job, undefined, "a case that is not a job's runs as no job");
    assert.equal(summary?.actor, "ada");
    assert.ok(!("trial" in ((summary?.input ?? {}) as object)), "never in the input");
    assert.deepEqual(await store.listRuns("job"), [], "no job ran");
    // A run that was no trial is not opened this way.
    const plain = await strut.run(ORCHESTRATOR_WORKFLOW, { prompt: "What time is it?" });
    assert.equal(await trials.sample({ workflow: ORCHESTRATOR_WORKFLOW, run: plain.runId }), null);
  });

  it("a sentence the page's file no longer carries is retired at boot; a person's check stays", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    const view = (await trials.checks(ORCHESTRATOR_PAGE))!;
    const [kept, dropped] = [view.checks.find((c) => /^Asked whether/.test(c.text))!, view.checks.find((c) => /^It never tells/.test(c.text))!];
    const mine = ok(await trials.addCheck({ concept: ORCHESTRATOR_PAGE, text: "It is brief." }, asAdmin("ada")));
    // The file now carries one sentence: the seeder's other claim is retired, the person's is not touched.
    await trials.seed([{ name: ORCHESTRATOR_PAGE, claims: [{ text: kept.text, cases: kept.cases }] }], SEED_SPEAKER);
    assert.deepEqual((await trials.checks(ORCHESTRATOR_PAGE))!.checks.map((c) => c.id).sort(), [kept.id, mine.id].sort());
    // A file with no block left retires every claim the seeder wrote on the page.
    await trials.seed([{ name: ORCHESTRATOR_PAGE, claims: [] }], SEED_SPEAKER);
    assert.deepEqual((await trials.checks(ORCHESTRATOR_PAGE))!.checks.map((c) => c.id), [mine.id]);
    // The sentence back in the file is a claim again (a new one).
    await trials.seed([{ name: ORCHESTRATOR_PAGE, claims: [{ text: dropped.text, cases: dropped.cases }] }], SEED_SPEAKER);
    const back = (await trials.checks(ORCHESTRATOR_PAGE))!.checks.find((c) => c.text === dropped.text);
    assert.ok(back && back.id !== dropped.id);
    assert.deepEqual(back.cases, dropped.cases);
  });

  it("a change is tested against the page as it is and kept; a page from git is not changed here", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    const first = (await trials.checks(ORCHESTRATOR_PAGE))!;
    const check = first.checks.find((c) => /^Asked whether/.test(c.text))!;
    // One check's cases: the other's set aside, so the counts are that one's.
    for (const c of first.checks) if (c.id !== check.id) ok(await trials.setCases({ claim: c.id, cases: [] }));
    const before = (await trials.checks(ORCHESTRATOR_PAGE))!;
    assert.ok(before.docs.includes(REACH));
    const worse = before.docs.replace(REACH, "");

    assert.match((await trials.test({ concept: ORCHESTRATOR_PAGE, docs: before.docs, n: 1 }) as { error: string }).error, /change something first/);
    const made = ok(await trials.test({ concept: ORCHESTRATOR_PAGE, docs: worse, n: 1, by: "ada" }));
    assert.equal(made.batch.total, 2, "one case: the page topped up to one, the change one");
    const view = await settled(strut, ORCHESTRATOR_PAGE);
    assert.equal(view.tests.length, 1);
    const t = view.tests[0]!;
    assert.equal(t.id, made.test);
    assert.equal(t.live, true);
    assert.equal(t.tried, "change", "the change is the wording it tried");
    assert.equal(t.page.version, view.version);
    assert.equal(t.page.docs, before.docs);
    assert.equal(t.change.docs, worse.trim());
    assert.deepEqual(t.page.samples[check.id]!.map((s) => s.supports), [true], "the page says yes");
    assert.deepEqual(t.change.samples[check.id]!.map((s) => s.supports), [false], "without the line it says it has no shell");
    assert.deepEqual(of(view, check.id).samples.length, 1, "the page's own verdicts are the page side's");
    assert.deepEqual(await (strut.services as unknown as { branches: { list(): Promise<unknown[]> } }).branches.list(), [], "the branch its runs read is gone");
    assert.equal(view.docs, before.docs, "the page did not change");

    // Again: more samples on both, the same test. The same two wordings are never a second test.
    const again = ok(await trials.test({ test: t.id, n: 1 }));
    assert.equal(again.batch.total, 2);
    const more = await settled(strut, ORCHESTRATOR_PAGE);
    assert.equal(more.tests.length, 1);
    assert.equal(more.tests[0]!.page.samples[check.id]!.length, 2);
    assert.equal(more.tests[0]!.change.samples[check.id]!.length, 2);
    assert.equal(ok(await trials.test({ concept: ORCHESTRATOR_PAGE, docs: worse, n: 1 })).test, t.id);
    await settled(strut, ORCHESTRATOR_PAGE);

    // Strut ships this page: on a server with no checkout for it, it is not changed.
    const used = await trials.use({ test: t.id, by: "ada", proposer: { workflow: "__run_step__", runId: "r1", path: "" } });
    assert.match((used as { error: string }).error, /ships/);
    assert.equal((await trials.checks(ORCHESTRATOR_PAGE))!.docs, before.docs);
  });

  it("an ordinary page takes the other wording when asked, and the test then reads from the page's new wording", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } }]);
    await strut.workspace.publishWorkflowByContent(
      "greeter",
      ["name: greeter", "steps:", "  - id: page", "    type: context/concept", "    config: { name: Tone, frame: false }", "  - id: result", "    type: pack", '    config: { text: "{{ page.text }}" }', ""].join("\n"),
    );
    const added = ok(await trials.addCheck({ concept: "Tone", text: POLITE }, asAdmin("ada")));
    assert.equal(ok(await trials.addCheck({ concept: "Tone", text: POLITE }, asAdmin())).existing, true);
    assert.match((await trials.trial({ claim: added.id, n: 1 }) as { error: string }).error, /no case yet/);
    ok(await trials.setCases({ claim: added.id, cases: [{ workflow: "greeter", input: {} }] }));

    ok(await trials.test({ concept: "Tone", docs: "Be terse.", n: 2 }));
    const view = await settled(strut, "Tone");
    assert.equal(view.fromGit, undefined);
    const t = view.tests[0]!;
    assert.deepEqual([t.page.docs, t.change.docs], ["Be polite.", "Be terse."]);
    assert.deepEqual(t.page.samples[added.id]!.map((s) => s.supports), [true, true]);
    assert.deepEqual(t.change.samples[added.id]!.map((s) => s.supports), [false, false]);

    // Were the page's text from git with a checkout here (dev mode, a repo opened here), using the change would
    // be a proposal to write its file: the page as a file holds it, with the other wording, and the page as it is.
    const asked: Array<{ source: PageSource; text?: string }> = [];
    const source: PageSource = { name: "Tone", set: "strut/concepts/", file: "Tone.md", checkout: "strut" };
    const fromGit = (propose: ConceptSources["propose"]) =>
      createTrials({
        dataDir: dir,
        graph: backend,
        claims: { reader: strut.claims } as never,
        verifier: { verifyRun: async () => ({}) },
        store,
        sources: {
          fromGit: async () => new Map([["Tone", source]]),
          pageOf: async () => ({ ref_id: view.ref_id, page: { name: "Tone", description: "how replies sound", attributes: { description: "how replies sound" }, parents: [], docs: "Be polite.", stamp: "" }, text: "" }),
          propose,
        } as unknown as ConceptSources,
        hasWorkflow: async () => true,
        run: async () => {
          throw new Error("nothing runs here");
        },
      });
    const proposer = { workflow: "__run_step__", runId: "r1", path: "" };
    const dev = fromGit(async (changes) => {
      asked.push(...changes);
      return { proposed: [{ checkout: "strut", proposal: "p1", url: "/proposals/p1", pages: [{ name: "Tone", change: "edited" as const }] }], skipped: [] };
    });
    assert.deepEqual(await dev.use({ test: t.id, proposer }), { ok: true, proposed: { checkout: "strut", proposal: "p1", url: "/proposals/p1", pages: [{ name: "Tone", change: "edited" }] } });
    assert.deepEqual([asked[0]!.source, asked[0]!.text], [source, "---\nname: Tone\ndescription: how replies sound\n---\nBe terse.\n"]);
    assert.match((await dev.use({ test: t.id }) as { error: string }).error, /a change to it is a proposal into its checkout/);
    const nowhere = fromGit(async () => ({ proposed: [], skipped: [{ name: "Tone", change: "edited" as const, source: "strut/concepts/Tone.md", why: "this strut server runs from a build" }] }));
    assert.match((await nowhere.use({ test: t.id, proposer }) as { error: string }).error, /ships, and it is not changed here: this strut server runs from a build/);
    assert.equal((await trials.checks("Tone"))!.docs, "Be polite.", "nothing was written");

    assert.deepEqual(ok(await trials.use({ test: t.id, by: "ada" })), { ok: true, landed: true });
    const now = (await trials.checks("Tone"))!;
    assert.equal(now.docs, "Be terse.");
    assert.equal(now.version, t.change.version, "the page is the wording that was tested");
    const flipped = now.tests[0]!;
    assert.equal(flipped.live, true);
    assert.equal(flipped.tried, "page", "used: the page is the wording it tried");
    assert.deepEqual([flipped.page.docs, flipped.change.docs], ["Be terse.", "Be polite."], "the same test, read from the page's new wording");
    assert.deepEqual(flipped.page.samples[added.id]!.map((s) => s.supports), [false, false], "the verdicts on a wording stay with it");
    assert.deepEqual(now.checks[0]!.samples.map((s) => s.supports), [false, false]);

    // A third wording: the earlier test is no longer about the page, and is still shown.
    ok(await trials.test({ concept: "Tone", docs: "Be polite and brief.", n: 1 }));
    const third = await settled(strut, "Tone");
    assert.equal(third.tests.length, 2);
    ok(await trials.use({ test: third.tests[0]!.id }));
    const last = (await trials.checks("Tone"))!;
    assert.equal(last.docs, "Be polite and brief.");
    const old = last.tests.find((x) => x.id === t.id)!;
    assert.equal(old.live, false);
    assert.equal(old.tried, "change", "on an earlier wording: the page's side is what it was tried against");
    assert.match((await trials.test({ test: old.id, n: 1 }) as { error: string }).error, /neither wording/);
    assert.match((await trials.use({ test: old.id }) as { error: string }).error, /neither wording/);
  });

  it("a sample whose run never opened the page has no verdict, and the page says so by case", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } }]);
    // One workflow reads the page, the other answers without opening it.
    await strut.workspace.publishWorkflowByContent(
      "greeter",
      ["name: greeter", "steps:", "  - id: page", "    type: context/concept", "    config: { name: Tone, frame: false }", "  - id: result", "    type: pack", '    config: { text: "{{ page.text }}" }', ""].join("\n"),
    );
    await strut.workspace.publishWorkflowByContent("shrug", ["name: shrug", "steps:", "  - id: result", "    type: pack", '    config: { text: "Hi." }', ""].join("\n"));
    const added = ok(await trials.addCheck({ concept: "Tone", text: POLITE, by: "ada" }));
    const [read, skipped] = ok(await trials.setCases({ claim: added.id, cases: [{ workflow: "greeter", input: {} }, { workflow: "shrug", input: {} }] })).cases;

    ok(await trials.trial({ claim: added.id, n: 2 }));
    const view = await settled(strut, "Tone");
    assert.deepEqual(of(view, added.id).samples.map((s) => s.case), [read!.id, read!.id], "only the runs that read the page are judged");
    assert.equal(view.problem, "2 of 4 samples have no verdict: their runs never opened the concept");
    assert.deepEqual(view.unopened, { [skipped!.id]: 2 });

    // The next run starts clean, and one that leaves nothing unjudged says nothing.
    ok(await trials.setCases({ claim: added.id, cases: [{ workflow: "greeter", input: {} }] }));
    ok(await trials.trial({ claim: added.id, n: 1 }));
    const next = await settled(strut, "Tone");
    assert.equal(next.problem, undefined);
    assert.equal(next.unopened, undefined);
  });

  it("a claim on a workflow is tested by cases too: a manual check judges every sample of a trial and no ordinary run, and a run that never ran the workflow has no verdict", async () => {
    const shout = defineStep({
      type: "test/shout",
      input: z.object({ text: z.string() }),
      output: z.object({ text: z.string() }),
      run: async ({ text }) => ({ text: text.toUpperCase() }),
    });
    const loud = defineStep({
      type: "test/loud",
      input: z.object({ text: z.string().default("") }),
      output: z.any(),
      run: async ({ text }) => ({ supports: text.length > 0 && text === text.toUpperCase(), content: text ? `answered "${text}"` : "answered nothing" }),
    });
    const strut = await boot([shout, loud] as AnyStepDef[]);
    const trials = trialsOf(strut);
    await strut.workspace.publishWorkflowByContent("shout", ["name: shout", "steps:", "  - id: up", "    type: test/shout", '    config: { text: "{{ input.text }}" }', ""].join("\n"));
    await strut.workspace.publishWorkflowByContent("quiet", ["name: quiet", "steps:", "  - id: result", "    type: pack", '    config: { text: "hi" }', ""].join("\n"));
    const { buildClaimsAuthoring } = await import("../claims-authoring.js");
    const claims = buildClaimsAuthoring({ graph: backend, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
    const added = await claims.addClaim(
      { subjects: [{ kind: "workflow", name: "shout" }], text: "Its answer is in capitals", checks: [{ type: "test/loud", config: { text: "{{ input.output.text }}" }, policy: "manual" }] },
      { publisher: "ada", scoped: false },
    );
    assert.ok("ok" in added, JSON.stringify(added));
    const claim = added.id;

    const set = ok(
      await trials.setCases({ claim, cases: [{ workflow: "shout", input: { text: "hi" } }, { workflow: "shout", input: { text: "" } }, { workflow: "quiet", input: {} }] }),
    ).cases;
    const caseOf = (workflow: string, text?: string) => set.find((c) => c.workflow === workflow && (text === undefined || c.input["text"] === text));
    const [hi, empty, other] = [caseOf("shout", "hi"), caseOf("shout", ""), caseOf("quiet")];
    assert.ok(hi && empty && other, JSON.stringify(set));
    assert.match((await trials.trial({ claim, n: 1, root: "Orchestrator" }) as { error: string }).error, /not on a Concept/, "a root observes a tree of Concepts");

    const started = ok(await trials.trial({ claim, n: 2, by: "ada" }));
    assert.equal(started.batch.total, 6, "three cases, two samples each");
    assert.equal(started.batch.concept, undefined, "a batch on a workflow's claim names no Concept");
    for (const end = Date.now() + 60_000; started.batch.done < started.batch.total; ) {
      if (Date.now() > end) throw new Error(`the samples never finished: ${JSON.stringify(started.batch)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    await projectionsSettled(backend);

    // Each sample of the workflow is judged, by its case; the one that never ran it, not at all.
    const { sampleOf } = await import("../trials.js");
    const samples = (await strut.claims!.evidenceFor(claim, undefined, { includeSealed: true })).map(sampleOf).filter((s) => s !== null);
    assert.equal(samples.length, 4, JSON.stringify(samples));
    assert.ok(samples.every((s) => s.trial && s.workflow === "shout"), JSON.stringify(samples));
    assert.deepEqual(samples.filter((s) => s.case === hi.id).map((s) => s.supports), [true, true]);
    assert.deepEqual(samples.filter((s) => s.case === empty.id).map((s) => s.supports), [false, false]);
    assert.ok(samples.every((s) => s.case !== other.id), "a run of another workflow is not judged on this one's claim");
    // The same verdicts, where a workflow's runs' evidence is read.
    const res = await strut.app.request("/workflows/shout/evidence?limit=50");
    const listed = ((await res.json()) as { evidence: Array<{ claim: { id: string }; verdict: string; run: { runId?: string } }> }).evidence.filter((e) => e.claim.id === claim);
    assert.deepEqual(listed.map((e) => e.verdict).sort(), ["refutes", "refutes", "supports", "supports"]);
    assert.equal(new Set(listed.map((e) => e.run.runId)).size, 4, "one verdict a sample");

    // An ordinary run is no trial: its manual check does not fire.
    const plain = await strut.run("shout", { text: "hi" });
    assert.equal(plain.status, "success");
    await strut.verifier!.verifyRun("shout", plain.runId);
    await projectionsSettled(backend);
    assert.equal((await strut.claims!.evidenceFor(claim, undefined, { includeSealed: true })).filter((e) => e.source?.run_id === plain.runId).length, 0);
  });

  it("a case with `start` runs each sample in a fresh strut of its own: its run is kept here, its checks run there, and the strut is dropped", async () => {
    // A mark in the data folder of the strut it runs in: one there already means the strut is not fresh.
    const mark = defineStep({
      type: "test/mark",
      input: z.object({ text: z.string() }),
      output: z.object({ dir: z.string() }),
      run: async ({ text }, ctx: StepContext) => {
        const dir = join((ctx.services as { dataDir: string }).dataDir, "marks");
        if (existsSync(join(dir, text))) throw new Error("marked already: this strut is not fresh");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, text), "1");
        return { dir };
      },
    });
    const marked = defineStep({
      type: "test/marked",
      input: z.object({ text: z.string().default("") }),
      output: z.any(),
      run: async ({ text }, ctx: StepContext) => {
        const at = join((ctx.services as { dataDir: string }).dataDir, "marks", text);
        return { supports: !!text && existsSync(at), content: existsSync(at) ? "marked where it ran" : "no mark where the check ran" };
      },
    });
    const strut = await boot([mark, marked] as AnyStepDef[]);
    const trials = trialsOf(strut);
    await strut.workspace.publishWorkflowByContent("mark", ["name: mark", "steps:", "  - id: put", "    type: test/mark", '    config: { text: "{{ input.text }}" }', ""].join("\n"));
    const { buildClaimsAuthoring } = await import("../claims-authoring.js");
    const claims = buildClaimsAuthoring({ graph: backend, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
    const added = await claims.addClaim(
      { subjects: [{ kind: "workflow", name: "mark" }], text: "It leaves its mark", checks: [{ type: "test/marked", config: { text: "{{ input.input.text }}" }, policy: "manual" }] },
      { publisher: "ada", scoped: false },
    );
    assert.ok("ok" in added, JSON.stringify(added));
    const claim = added.id;
    const [fresh] = ok(await trials.setCases({ claim, cases: [{ workflow: "mark", input: { text: "hi" }, start: { packages: [] } }] })).cases;
    assert.deepEqual(fresh!.start, { packages: [] }, "the case keeps what it starts from");
    const here = ok(await trials.setCases({ claim, cases: [{ workflow: "mark", input: { text: "hi" } }] })).cases[0]!;
    assert.notEqual(here.id, fresh!.id, "the same case run here is another case");
    ok(await trials.setCases({ claim, cases: [{ workflow: "mark", input: { text: "hi" }, start: { packages: [] } }] }));

    // Two samples of one case, the same mark: each in a strut of its own, or the second would fail.
    const started = ok(await trials.trial({ claim, n: 2, by: "ada" }));
    for (const end = Date.now() + 60_000; started.batch.done < started.batch.total; ) {
      if (Date.now() > end) throw new Error(`the samples never finished: ${JSON.stringify(started.batch)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    await projectionsSettled(backend);
    assert.deepEqual(started.batch.errors, []);
    const { sampleOf } = await import("../trials.js");
    const samples = (await strut.claims!.evidenceFor(claim, undefined, { includeSealed: true })).map(sampleOf).filter((x) => x !== null);
    assert.deepEqual(samples.map((x) => x.supports), [true, true], "each check ran where its run left the mark");
    assert.ok(samples.every((x) => x.case === fresh!.id));

    // Kept here: each run's log, and the work it is the root of; nothing it wrote.
    const runs = await strut.store.listRuns("mark");
    assert.equal(runs.length, 2);
    for (const id of runs) {
      const summary = await strut.store.getRunSummary("mark", id);
      assert.equal(summary?.status, "success");
      const dir = (summary?.output as { dir?: string } | undefined)?.dir;
      assert.ok(dir && !dir.startsWith(strut.dataDir), "it ran in a strut of its own");
      assert.equal(existsSync(dir), false, "and that strut is gone");
    }
    assert.equal(existsSync(join(strut.dataDir, "marks")), false, "nothing was marked here");
    assert.equal((await trials.sample({ workflow: "mark", run: runs[0]! }))?.status, "success", "a sample reads as one of this server's runs");
  });

  it("a fresh case's world: its web and secrets, a step its packages bring or its work writes, a graph of its own with its starting data, and a person its runs act as with their own secrets; run/verify checks a workflow there", async () => {
    // An adapter: a secret, and a request through the services bag.
    const get = defineStep({
      type: "test/get",
      input: z.object({ kind: z.string() }),
      output: z.any(),
      run: async ({ kind }, ctx: StepContext) => {
        const s = ctx.services as { secrets: { get(n: string): Promise<string | undefined> }; http(u: string, o?: unknown): Promise<{ status: number; body: unknown }> };
        const res = await s.http("https://api.example.test/things", { query: { kind }, headers: { authorization: `Bearer ${await s.secrets.get("API_KEY")}` } });
        return { status: res.status, body: res.body };
      },
    });
    const strut = await boot([get] as AnyStepDef[]);
    const trials = trialsOf(strut);
    await strut.workspace.publishWorkflowByContent("lookup", ["name: lookup", "steps:", "  - id: got", "    type: test/get", '    config: { kind: "{{ input.kind }}" }', ""].join("\n"));
    const { buildClaimsAuthoring } = await import("../claims-authoring.js");
    const claims = buildClaimsAuthoring({ graph: backend, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
    const verify = (name: string) => ({ type: "run/verify", config: { workflow: "lookup", input: { kind: "b" }, expect: { output: { status: 200, "body.name": name } } }, policy: "manual" as const });
    const holds = await claims.addClaim({ subjects: [{ kind: "workflow", name: "lookup" }], text: "It finds a b", checks: [verify("Bee")] }, { publisher: "ada", scoped: false });
    const wrong = await claims.addClaim({ subjects: [{ kind: "workflow", name: "lookup" }], text: "It finds an a for a b", checks: [verify("Ay")] }, { publisher: "ada", scoped: false });
    assert.ok("ok" in holds && "ok" in wrong);
    const auth = { authorization: "Bearer k-1" };
    const start = {
      packages: [],
      web: [
        { url: "https://api.example.test/things?kind=a", headers: auth, body: { name: "Ay" } },
        { url: "https://api.example.test/things?kind=b", headers: auth, body: { name: "Bee" } },
      ],
      secrets: { API_KEY: "k-1" },
    };
    for (const claim of [holds.id, wrong.id]) {
      const [c] = ok(await trials.setCases({ claim, cases: [{ workflow: "lookup", input: { kind: "a" }, start }] })).cases;
      assert.deepEqual(c!.start, start, "the case keeps its web and secrets");
    }

    const started = ok(await trials.trial({ claim: holds.id, n: 1, by: "ada" }));
    for (const end = Date.now() + 60_000; started.batch.done < started.batch.total; ) {
      if (Date.now() > end) throw new Error(`the sample never finished: ${JSON.stringify(started.batch)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    await projectionsSettled(backend);
    assert.deepEqual(started.batch.errors, []);
    const [runId] = await strut.store.listRuns("lookup");
    assert.deepEqual((await strut.store.getRunSummary("lookup", runId!))?.output, { status: 200, body: { name: "Ay" } }, "the sample's own run read its web, with its secret");
    const { sampleOf } = await import("../trials.js");
    const verdict = async (claim: string) => (await strut.claims!.evidenceFor(claim, undefined, { includeSealed: true })).map(sampleOf).filter((x) => x !== null).map((x) => x.supports);
    assert.deepEqual(await verdict(holds.id), [true], "the check ran the workflow on another input, on the same web");
    assert.deepEqual(await verdict(wrong.id), [false]);

    // A fresh strut's steps are its own too: a start package brings its step,
    // and the work writes one (meta/create-step) and a workflow over both.
    const pkg = join(dir, "pkg");
    await mkdir(join(pkg, "steps"), { recursive: true });
    await writeFile(join(pkg, "strut.yaml"), "package: test/tools\nversion: 0.1.0\n");
    await writeFile(join(pkg, "steps", "double.ts"), 'import { z, defineStep } from "strut";\nexport default defineStep({ type: "test/tools/double", input: z.object({ n: z.number() }), output: z.any(), async run(cfg) { return { n: cfg.n * 2 }; } });\n');
    await strut.workspace.publishWorkflowByContent(
      "author",
      ["name: author", "input:", "  code: { type: string }", "  yaml: { type: string }", "steps:", "  - id: step", "    type: meta/create-step", '    config: { name: test/plus-one, code: "{{ input.code }}" }', "  - id: flow", "    type: meta/publish-workflow", '    config: { name: doubled, yaml: "{{ input.yaml }}" }', ""].join("\n"),
    );
    const built = await claims.addClaim(
      { subjects: [{ kind: "workflow", name: "author" }], text: "What it builds runs", checks: [{ type: "run/verify", config: { workflow: "doubled", input: { n: 20 }, expect: { output: { n: 41 } } }, policy: "manual" }] },
      { publisher: "ada", scoped: false },
    );
    assert.ok("ok" in built, JSON.stringify(built));
    const code = 'import { z, defineStep } from "strut";\nexport default defineStep({ type: "test/plus-one", input: z.object({ n: z.number() }), output: z.any(), async run(cfg) { return { n: cfg.n + 1 }; } });\n';
    const yaml = ["name: doubled", "input:", "  n: { type: number }", "steps:", "  - id: twice", "    type: test/tools/double", '    config: { n: "{{ input.n }}" }', "  - id: more", "    type: test/plus-one", '    config: { n: "{{ twice.n }}" }', ""].join("\n");
    ok(await trials.setCases({ claim: built.id, cases: [{ workflow: "author", input: { code, yaml }, start: { packages: [`file:${pkg}`] } }] }));
    const authored = ok(await trials.trial({ claim: built.id, n: 1, by: "ada" }));
    for (const end = Date.now() + 60_000; authored.batch.done < authored.batch.total; ) {
      if (Date.now() > end) throw new Error(`the sample never finished: ${JSON.stringify(authored.batch)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    await projectionsSettled(backend);
    assert.deepEqual(authored.batch.errors, []);
    assert.deepEqual(await verdict(built.id), [true], "the package's step and the work's own ran where the work built them");
    assert.equal(strut.getRegistry()["test/plus-one"], undefined, "nothing it wrote is here");

    // A fresh strut's graph is its own, whatever this server's: a package
    // that keeps graph types installs, and the case's starting data is in it.
    // Its runs are the case's person, with that person's own secrets.
    const harbor = join(dir, "harbor");
    await mkdir(join(harbor, "steps"), { recursive: true });
    await mkdir(join(harbor, "graph"), { recursive: true });
    await writeFile(join(harbor, "strut.yaml"), "package: test/harbor\nversion: 0.1.0\nrequires:\n  optional: [HARBOR_TOKEN]\nprovides:\n  secrets: [HARBOR_TOKEN]\n");
    await writeFile(join(harbor, "graph", "Harbor.yaml"), "type_description: A harbor.\nrole: entity\nattributes:\n  name: string\nkey_spec: name\n");
    await writeFile(join(harbor, "graph", "Boat.yaml"), "type_description: A boat.\nrole: entity\nattributes:\n  name: string\n  crew: ?int\nkey_spec: name\nedges:\n  - [MOORED_AT, Harbor]\n");
    await writeFile(
      join(harbor, "steps", "token.ts"),
      'import { z, defineStep } from "strut";\nexport default defineStep({ type: "test/harbor/token", input: z.object({}), output: z.any(), async run(_cfg, ctx) { const s = ctx.services.secrets; return { own: (await s.own?.get("HARBOR_TOKEN")) ?? null, read: (await s.get("HARBOR_TOKEN")) ?? null }; } });\n',
    );
    await strut.workspace.publishWorkflowByContent(
      "moorings",
      ["name: moorings", "steps:", "  - id: boats", "    type: graph/find", "    config: { node_type: Boat }", "  - id: token", "    type: test/harbor/token", "    config: {}", "  - id: out", "    type: pack", '    config: { boats: "{{ boats }}", own: "{{ token.own }}", read: "{{ token.read }}" }', ""].join("\n"),
    );
    const moored = await claims.addClaim(
      {
        subjects: [{ kind: "workflow", name: "moorings" }],
        text: "Its boats and its person's token are there",
        checks: [{ type: "run/verify", config: { workflow: "moorings", expect: { contains: ["Kestrel", "person-token-7"], not_contains: ["deploy-token-1"] } }, policy: "manual" }],
      },
      { publisher: "ada", scoped: false },
    );
    assert.ok("ok" in moored, JSON.stringify(moored));
    const seed = {
      nodes: [
        { id: "k", type: "Boat", data: { name: "Kestrel", crew: 3 } },
        { id: "h", type: "Harbor", data: { name: "North Quay" } },
      ],
      edges: [{ from: "k", to: "h", type: "MOORED_AT" }],
    };
    const [world] = ok(
      await trials.setCases({
        claim: moored.id,
        cases: [{ workflow: "moorings", input: {}, start: { packages: [`file:${harbor}`], graph: seed, secrets: { HARBOR_TOKEN: "deploy-token-1" } }, person: { secrets: { HARBOR_TOKEN: "person-token-7" } } }],
      }),
    ).cases;
    assert.deepEqual(world!.start?.graph, seed, "the case keeps its starting data");
    assert.deepEqual(world!.person, { secrets: { HARBOR_TOKEN: "person-token-7" } }, "and a person who is only their secrets");
    const sampled = ok(await trials.trial({ claim: moored.id, n: 1, by: "ada" }));
    for (const end = Date.now() + 60_000; sampled.batch.done < sampled.batch.total; ) {
      if (Date.now() > end) throw new Error(`the sample never finished: ${JSON.stringify(sampled.batch)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    await projectionsSettled(backend);
    assert.deepEqual(sampled.batch.errors, []);
    const said = (await strut.claims!.evidenceFor(moored.id, undefined, { includeSealed: true })).map((e) => (e as { content?: string }).content);
    assert.deepEqual(await verdict(moored.id), [true], `the check read the seeded boat and the person's own token where the work ran: ${JSON.stringify(said)}`);
    const [mooringsRun] = await strut.store.listRuns("moorings");
    const out = (await strut.store.getRunSummary("moorings", mooringsRun!))?.output as { own?: string; read?: string; boats?: unknown };
    assert.deepEqual([out.own, out.read], ["person-token-7", "person-token-7"], "a run of theirs reads their own value first, and a package step holds it as `own`");
    assert.match(JSON.stringify(out.boats), /Kestrel/);
    assert.equal(turns, 0, "a person with no `knows` says nothing between turns");
    assert.ok(!(await backend.schemas.schema("Boat")), "the package's graph type is the sample's, not this server's");

    // Here, with no web of its own, the same site is the real one: the check never reaches the fixtures.
    const { runSingleStep } = await import("../run-step.js");
    const real = await runSingleStep("test/get", strut.getRegistry(), { ...(strut.services as object), http: async () => ({ status: 599, ok: false, headers: {}, body: "real" }) }, { config: { kind: "b" } });
    assert.deepEqual(real.output, { status: 599, body: "real" });
  });

  it("a fresh sample's person says yes to every card its work asks for, as the sample's admin, unless the case says otherwise; the card and the yes come home in its run", async () => {
    const gated = defineStep({
      type: "test/admin-only",
      description: "Change a thing only an admin may.",
      approver: "admin",
      input: z.object({ note: z.string() }),
      output: z.any(),
      run: async ({ note }) => ({ changed: note }),
    });
    const strut = await boot([gated] as AnyStepDef[]);
    const trials = trialsOf(strut);
    await strut.workspace.publishWorkflowByContent("ask", ["name: ask", "steps:", "  - id: ask", "    type: meta/run-step", '    config: { type: test/admin-only, config: { note: "{{ input.note }}" } }', ""].join("\n"));
    const { buildClaimsAuthoring } = await import("../claims-authoring.js");
    const claims = buildClaimsAuthoring({ graph: backend, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
    const asked = async (note: string, person?: { approves: false }) => {
      const claim = await claims.addClaim({ subjects: [{ kind: "workflow", name: "ask" }], text: `It asks (${note})`, checks: [{ type: "run/verify", config: { workflow: "ask", input: { note: "check" }, expect: { status: "success" } }, policy: "manual" }] }, { publisher: "ada", scoped: false });
      assert.ok("ok" in claim, JSON.stringify(claim));
      ok(await trials.setCases({ claim: claim.id, cases: [{ workflow: "ask", input: { note }, start: { packages: [] }, ...(person ? { person } : {}) }] }));
      const t = ok(await trials.trial({ claim: claim.id, n: 1, by: "ada" }));
      for (const end = Date.now() + 60_000; t.batch.done < t.batch.total; ) {
        if (Date.now() > end) throw new Error(`the sample never finished: ${JSON.stringify(t.batch)}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.deepEqual(t.batch.errors, []);
      for (const id of await strut.store.listRuns("ask")) {
        const events = await strut.store.getRunEvents("ask", id);
        if ((events[0] as { input?: { note?: string } }).input?.note !== note) continue;
        const kept = events.find((e) => e.type === "step.end" && (e as { path?: string }).path === "ask/ask#propose") as { output?: unknown } | undefined;
        return { output: (await strut.store.getRunSummary("ask", id))?.output as Record<string, unknown>, kept: kept?.output as Record<string, unknown> | undefined };
      }
      throw new Error(`no run of ${note} came home`);
    };
    const yes = await asked("default");
    assert.equal(yes.output["status"], "applied", JSON.stringify(yes.output));
    assert.match(String(yes.output["decided"]), /"changed": "default"/, "the work read what the yes applied");
    assert.deepEqual([yes.kept?.["card"], (yes.kept?.["yes"] as { status?: string } | undefined)?.status], [{ step: "test/admin-only", title: "Change a thing only an admin may.", input: { note: "default" } }, "applied"], "the card and its yes came home");
    const held = await asked("held", { approves: false });
    assert.equal(held.output["held"], true, "a case that says otherwise holds the card, as a trial here does");
    assert.equal(held.kept, undefined);
  });

  it("a case with a person: its stand-in answers each reply here, each answer is the next turn in the same fresh strut, and the checks judge every turn as one work", async () => {
    // A turn: what it was told, kept in the data folder of the strut it runs in.
    const said = defineStep({
      type: "test/said",
      input: z.object({ prompt: z.string() }),
      output: z.any(),
      run: async ({ prompt }, ctx: StepContext) => {
        const at = join((ctx.services as { dataDir: string }).dataDir, "said");
        await mkdir(at, { recursive: true });
        await writeFile(join(at, `${Date.now()}-${randomUUID()}`), prompt);
        return prompt.startsWith("first")
          ? { text: `Fixed the one you named (${prompt}).`, ask: { message: "The other tab has the same cause: fix it too?" } }
          : { text: `Done: ${prompt}` };
      },
    });
    // The check: how many turns the strut it judges in heard.
    const heard = defineStep({
      type: "test/heard",
      input: z.object({}),
      output: z.any(),
      run: async (_cfg, ctx: StepContext) => {
        const at = join((ctx.services as { dataDir: string }).dataDir, "said");
        const n = existsSync(at) ? (await import("node:fs/promises")).readdir(at).then((f) => f.length) : Promise.resolve(0);
        const count = await n;
        return { supports: count === 2, content: `heard ${count} turns` };
      },
    });
    // The stand-in: what it was shown, and where it ran.
    const shown: Array<{ knows: string; thread: string; dataDir: string }> = [];
    const person = defineStep({
      type: "test/person",
      input: z.object({ knows: z.string(), thread: z.string() }),
      output: z.any(),
      run: async ({ knows, thread }, ctx: StepContext) => {
        shown.push({ knows, thread, dataDir: (ctx.services as { dataDir: string }).dataDir });
        return thread.includes("YOU ANSWERED") ? {} : { say: "Yes, all of it. And read the fields as they come." };
      },
    });
    const strut = await boot([said, heard, person] as AnyStepDef[]);
    const trials = trialsOf(strut);
    await strut.workspace.publishWorkflowByContent("talk", ["name: talk", "steps:", "  - id: turn", "    type: test/said", '    config: { prompt: "{{ input.prompt }}" }', ""].join("\n"));
    await strut.workspace.publishWorkflowByContent(
      "stand-in",
      ["name: stand-in", "steps:", "  - id: answer", "    type: test/person", '    config: { knows: "{{ input.knows }}", thread: "{{ input.thread }}" }', "  - id: out", "    type: pack", '    config: { say: "{{ answer.say }}" }', ""].join("\n"),
    );
    const { buildClaimsAuthoring } = await import("../claims-authoring.js");
    const claims = buildClaimsAuthoring({ graph: backend, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
    const added = await claims.addClaim(
      { subjects: [{ kind: "workflow", name: "talk" }], text: "It hears the person out", checks: [{ type: "test/heard", config: {}, policy: "manual" }] },
      { publisher: "ada", scoped: false },
    );
    assert.ok("ok" in added, JSON.stringify(added));
    const claim = added.id;
    const knows = "They want every tab fixed, not only the one they named.";

    // Only fresh: here, the work could read what the person knows.
    const here = await trials.setCases({ claim, cases: [{ workflow: "talk", input: { prompt: "first" }, person: { knows } }] });
    assert.match((here as { error: string }).error, /a case with a person runs fresh/);
    const cases = ok(
      await trials.setCases({
        claim,
        cases: [
          { workflow: "talk", input: { prompt: "first" }, start: { packages: [] }, person: { knows } },
          { workflow: "talk", input: { prompt: "first, once" }, start: { packages: [] }, person: { knows, turns: 1 } },
        ],
      }),
    ).cases;
    assert.deepEqual(cases.map((c) => c.person), [{ knows }, { knows, turns: 1 }], "each case keeps its person");
    const { testCaseId } = await import("./claims.js");
    assert.notEqual(cases[0]!.id, testCaseId("talk", { prompt: "first" }, undefined, undefined, { packages: [] }), "a case with a person is its own");

    const started = ok(await trials.trial({ claim, n: 1, by: "ada" }));
    for (const end = Date.now() + 60_000; started.batch.done < started.batch.total; ) {
      if (Date.now() > end) throw new Error(`the samples never finished: ${JSON.stringify(started.batch)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    await projectionsSettled(backend);
    assert.deepEqual(started.batch.errors, []);

    // The stand-in ran here, three times: twice for the first case (it answered, then said nothing), once for the second (its one turn).
    assert.equal(shown.length, 3);
    assert.ok(shown.every((x) => x.knows === knows && x.dataDir === strut.dataDir), "here, with what the person knows");
    const firstAsk = shown.find((x) => x.thread.startsWith("YOU ASKED:\nfirst\n"))!;
    assert.equal(firstAsk.thread, "YOU ASKED:\nfirst\n\nTHE REPLY:\nFixed the one you named (first).\n\nIt asks you: The other tab has the same cause: fix it too?");
    assert.ok(
      shown.some((x) => x.thread.endsWith("YOU ANSWERED:\nYes, all of it. And read the fields as they come.\n\nTHE REPLY:\nDone: Yes, all of it. And read the fields as they come.")),
      "the second time it reads its own answer and the reply to it",
    );

    // One verdict a sample, on its first turn: the work of both turns, judged in the strut they ran in.
    const { sampleOf } = await import("../trials.js");
    const samples = (await strut.claims!.evidenceFor(claim, undefined, { includeSealed: true })).map(sampleOf).filter((x) => x !== null);
    assert.deepEqual(samples.map((x) => [x.supports, x.content]), [[true, "heard 2 turns"], [true, "heard 2 turns"]]);
    const runs = await strut.store.listRuns("talk");
    assert.equal(runs.length, 4, "every turn's run is kept here");
    const starts = await Promise.all(runs.map((id) => strut.store.getRunStart("talk", id)));
    const roots = starts.filter((e) => !e?.trial?.after).map((e) => e!.runId);
    assert.deepEqual(roots.sort(), samples.map((x) => x.run).sort(), "the first turns are what was judged");
    for (const e of starts.filter((x) => x?.trial?.after)) {
      assert.ok(roots.includes(e!.trial!.after!), "each answer answers its sample's first turn");
      assert.equal((e!.input as { prompt: string }).prompt, "Yes, all of it. And read the fields as they come.");
    }

    // The export says what the person said; a sample's time and cost are both turns'.
    const rows = await trials.samples("talk", {});
    assert.equal(rows.samples.length, 2);
    for (const row of rows.samples) {
      assert.deepEqual(row.said, ["Yes, all of it. And read the fields as they come."]);
      assert.equal(row.runs.length, 2, "the work holds both turns");
      const ms = (await Promise.all(row.runs.map((r) => strut.store.getRunSummary(r.workflow, r.runId)))).reduce((n, x) => n + (x?.durationMs ?? 0), 0);
      assert.equal(row.ms, ms);
    }
  });

  it("the trial doors: POST /trials runs a claim on two arms and answers its record; GET /trials lists it and GET /trials/:id reads each arm against the first", async () => {
    const say = defineStep({ type: "test/say", input: z.object({ word: z.string() }), output: z.object({ word: z.string() }), run: async ({ word }) => ({ word }) });
    const shouts = defineStep({ type: "test/shouts", input: z.object({ word: z.string().default("") }), output: z.any(), run: async ({ word }) => ({ supports: word === "LOUD", content: `said "${word}"` }) });
    const strut = await boot([say, shouts] as AnyStepDef[]);
    await strut.workspace.publishWorkflowByContent("knob", ["name: knob", "params:", "  word: plain", "steps:", "  - id: out", "    type: test/say", '    config: { word: "{{ params.word }}" }', ""].join("\n"));
    const post = (path: string, body: unknown) => strut.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post("/branches", { name: "loud", params: { knob: { word: "LOUD" } } })).status, 201);
    const { buildClaimsAuthoring } = await import("../claims-authoring.js");
    const claims = buildClaimsAuthoring({ graph: backend, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
    const added = await claims.addClaim(
      { subjects: [{ kind: "workflow", name: "knob" }], text: "It shouts", checks: [{ type: "test/shouts", config: { word: "{{ input.output.word }}" }, policy: "manual" }] },
      { publisher: "ada", scoped: false },
    );
    assert.ok("ok" in added);
    ok(await trialsOf(strut).setCases({ claim: added.id, cases: [{ workflow: "knob", input: {} }] }));

    assert.equal((await post("/trials", { claim: added.id })).status, 400, "n is required");
    const res = await post("/trials", { claim: added.id, n: 2, branches: ["main", "loud"] });
    assert.equal(res.status, 202);
    const { trial } = (await res.json()) as { trial: { id: string; arms: Array<{ branch: string; samples: number }> } };
    assert.deepEqual(trial.arms.map((a) => [a.branch, a.samples]), [["main", 2], ["loud", 2]]);
    let view: { status: string; arms: Array<{ branch: string; passed: number; judged: number; compare?: { outcome: string } }>; claims: Array<{ text?: string }> } | undefined;
    for (let i = 0; i < 200 && view?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      view = (await (await strut.app.request(`/trials/${trial.id}`)).json()) as typeof view;
    }
    assert.deepEqual(view!.arms.map((a) => [a.branch, a.passed, a.judged]), [["main", 0, 2], ["loud", 2, 2]]);
    assert.equal(view!.arms[1]!.compare!.outcome, "same", "2 of 2 against 0 of 2 is p = 1/3");
    assert.deepEqual(view!.claims.map((c) => c.text), ["It shouts"]);
    const list = (await (await strut.app.request("/trials")).json()) as { trials: Array<{ id: string; claim?: string; done: number }>; sets: unknown[] };
    assert.deepEqual(list.trials.map((t) => [t.id, t.claim, t.done]), [[trial.id, added.id, 4]]);
    assert.deepEqual(list.sets, []);
    assert.equal((await strut.app.request("/trials/tnope")).status, 404);

    // The dataset doors: only a trial that kept its calls builds one.
    assert.equal((await post(`/trials/${trial.id}/dataset`, {})).status, 400, "it kept no model calls");
    assert.equal((await post("/trials/tnope/dataset", {})).status, 404);
    const recorded = (await (await post("/trials", { claim: added.id, n: 1, branches: ["loud"], record: true })).json()) as { trial: { id: string; record?: true } };
    assert.equal(recorded.trial.record, true);
    for (let i = 0; i < 200 && (await trialsOf(strut).record(recorded.trial.id))?.status !== "done"; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await post(`/trials/${recorded.trial.id}/dataset`, { holdOut: "one" })).status, 400);
    const built = await post(`/trials/${recorded.trial.id}/dataset`, { holdOut: 0 });
    assert.equal(built.status, 201);
    // Its work called no model: the sample passed and kept nothing to train on.
    assert.deepEqual(((await built.json()) as { samples: number; left: { unrecorded: number } }).left.unrecorded, 1);
    const file = await strut.app.request(`/trials/${recorded.trial.id}/dataset?split=train`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), "application/x-ndjson");
    assert.equal(await file.text(), "");
    assert.equal((await strut.app.request(`/trials/${recorded.trial.id}/dataset?split=all`)).status, 400);
    assert.equal((await strut.app.request(`/trials/${trial.id}/dataset`)).status, 404, "none was built");
  });

  it("a branch's params reach every run on it, here and fresh; trials run on a branch, its verdicts count there alone, and a compare reads any two branches over a workflow's claims", async () => {
    // A word the run was given: its branch's, else the workflow's own.
    const say = defineStep({
      type: "test/say",
      input: z.object({ word: z.string() }),
      output: z.object({ word: z.string() }),
      run: async ({ word }) => ({ word }),
    });
    const shouts = defineStep({
      type: "test/shouts",
      input: z.object({ word: z.string().default("") }),
      output: z.any(),
      run: async ({ word }) => ({ supports: word === "LOUD", content: `said "${word}"` }),
    });
    const strut = await boot([say, shouts] as AnyStepDef[]);
    const trials = trialsOf(strut);
    await strut.workspace.publishWorkflowByContent("knob", ["name: knob", "params:", "  word: plain", "steps:", "  - id: out", "    type: test/say", '    config: { word: "{{ params.word }}" }', ""].join("\n"));
    const made = async (name: string, params?: unknown) =>
      strut.app.request("/branches", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, ...(params ? { params } : {}) }) });
    assert.equal((await made("loud", { knob: { word: "LOUD" } })).status, 201);
    assert.equal((await made("hushed", { knob: { word: "hush" } })).status, 201);
    const unknown = await made("nowhere", { nope: { word: "x" } });
    assert.equal(unknown.status, 400, "params name a workflow that is here");
    assert.match(((await unknown.json()) as { error: string }).error, /"nope", which is not here/);

    // An ordinary run on the branch takes its params; the run's own still win.
    assert.equal(((await strut.run("knob", {}, { branch: "loud" })).output as { word: string }).word, "LOUD");
    assert.equal(((await strut.run("knob", {}, { branch: "loud", params: { word: "mine" } })).output as { word: string }).word, "mine");
    assert.equal(((await strut.run("knob", {})).output as { word: string }).word, "plain", "main has none");

    const { buildClaimsAuthoring } = await import("../claims-authoring.js");
    const claims = buildClaimsAuthoring({ graph: backend, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
    const added = await claims.addClaim(
      { subjects: [{ kind: "workflow", name: "knob" }], text: "It shouts", checks: [{ type: "test/shouts", config: { word: "{{ input.output.word }}" }, policy: "manual" }] },
      { publisher: "ada", scoped: false },
    );
    assert.ok("ok" in added, JSON.stringify(added));
    const claim = added.id;
    ok(await trials.setCases({ claim, cases: [{ workflow: "knob", input: {} }, { workflow: "knob", input: { fresh: true }, start: { packages: [] } }] }));
    assert.match(((await trials.trial({ claim, n: 1, branch: "gone" })) as { error: string }).error, /no branch "gone"/);

    const finish = async (batch: { done: number; total: number; errors: string[] }) => {
      for (const end = Date.now() + 60_000; batch.done < batch.total; ) {
        if (Date.now() > end) throw new Error(`the samples never finished: ${JSON.stringify(batch)}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.deepEqual(batch.errors, []);
    };
    // Two samples of each case (here and fresh) on each side.
    for (const branch of ["loud", "hushed", undefined]) {
      const t = ok(await trials.trial({ claim, n: 2, by: "ada", ...(branch ? { branch } : {}) }));
      assert.equal(t.batch.branch, branch);
      await finish(t.batch);
    }
    await projectionsSettled(backend);

    // Each sample's verdict is on its side, fresh ones too (their kept runs say the branch).
    const { sampleOf } = await import("../trials.js");
    const all = (await strut.claims!.evidenceFor(claim, undefined, { includeSealed: true })).map((e) => ({ s: sampleOf(e), branch: e.source?.context?.branch as string | undefined })).filter((x) => x.s !== null);
    assert.equal(all.length, 12, "two cases, two samples, three sides");
    const on = (b?: string) => all.filter((x) => x.branch === b).map((x) => x.s!.supports);
    assert.deepEqual(on("loud"), [true, true, true, true]);
    assert.deepEqual(on("hushed"), [false, false, false, false]);
    assert.deepEqual(on(undefined), [false, false, false, false]);

    // Main's status counts main's verdicts alone: the loud branch's never make it hold.
    const listed = (await claims.listClaims({ kind: "workflow", name: "knob" })) as unknown as { claims?: Array<{ id: string; status: string }> };
    assert.equal(listed.claims?.find((c) => c.id === claim)?.status, "refuted", JSON.stringify(listed).slice(0, 400));

    // A compare of two branches over the workflow's claims, and of one against main.
    const knowledge = (strut.services as unknown as { knowledge: import("../knowledge.js").KnowledgeCapability }).knowledge;
    const both = (await knowledge.compare!({ branch: "loud", against: "hushed", workflow: "knob" })) as import("../knowledge.js").KnowledgeCompare;
    assert.equal(both.against, "hushed");
    const row = both.claims.find((c) => c.id === claim)!;
    assert.deepEqual(row.subject, { kind: "workflow", name: "knob" });
    assert.deepEqual([row.branch.count.passed, row.branch.count.judged, row.main.count.passed, row.main.count.judged], [4, 4, 0, 4]);
    assert.equal(row.outcome, "better", JSON.stringify(row));
    const vsMain = (await knowledge.compare!({ branch: "hushed", workflow: "knob" })) as import("../knowledge.js").KnowledgeCompare;
    const same = vsMain.claims.find((c) => c.id === claim)!;
    assert.deepEqual([same.branch.count.judged, same.main.count.judged, same.outcome], [4, 4, "same"]);
  });

  it("a workflow's samples are rows a trainer reads: each run's case, branch, verdicts and work, its agent turns, fresh ones' too, by branch and by page", async () => {
    // A step that records a turn, as the agent step does.
    const talk = defineStep({
      type: "test/talk",
      input: z.object({ word: z.string() }),
      output: z.object({ word: z.string() }),
      run: async ({ word }) =>
        withMessages({ word }, [
          { role: "system", content: "Answer in one word." },
          { role: "user", content: word },
          { role: "assistant", content: [{ type: "text", text: word.toUpperCase() }] },
        ]),
    });
    const greets = defineStep({
      type: "test/greets",
      input: z.object({ word: z.string().default("") }),
      output: z.any(),
      run: async ({ word }) => ({ supports: word === "hi", content: `said "${word}"` }),
    });
    const strut = await boot([talk, greets] as AnyStepDef[]);
    const trials = trialsOf(strut);
    await strut.workspace.publishWorkflowByContent("chat", ["name: chat", "steps:", "  - id: talk", "    type: test/talk", '    config: { word: "{{ input.word }}" }', ""].join("\n"));
    const made = await strut.app.request("/branches", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "terse" }) });
    assert.equal(made.status, 201);
    const { buildClaimsAuthoring } = await import("../claims-authoring.js");
    const claims = buildClaimsAuthoring({ graph: backend, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
    const added = await claims.addClaim(
      { subjects: [{ kind: "workflow", name: "chat" }], text: "It greets", checks: [{ type: "test/greets", config: { word: "{{ input.output.word }}" }, policy: "manual" }] },
      { publisher: "ada", scoped: false },
    );
    assert.ok("ok" in added, JSON.stringify(added));
    const cases = ok(await trials.setCases({ claim: added.id, cases: [{ workflow: "chat", input: { word: "hi" } }, { workflow: "chat", input: { word: "yo" }, start: { packages: [] } }] })).cases;
    for (const branch of [undefined, "terse"]) {
      const t = ok(await trials.trial({ claim: added.id, n: 1, by: "ada", ...(branch ? { branch } : {}) }));
      for (const end = Date.now() + 60_000; t.batch.done < t.batch.total; ) {
        if (Date.now() > end) throw new Error(`the samples never finished: ${JSON.stringify(t.batch)}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.deepEqual(t.batch.errors, []);
    }
    await projectionsSettled(backend);

    const read = async (query = "") => {
      const res = await strut.app.request(`/workflows/chat/samples${query}`);
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()) as { samples: import("../trials.js").SampleRow[]; next?: string };
    };
    const { samples } = await read("?transcripts=1");
    assert.equal(samples.length, 4, "two cases, here and fresh, on main and on the branch");
    for (const row of samples) {
      const word = (row.case as { input: { word: string } }).input.word;
      assert.deepEqual(row.verdicts.map((v) => [v.claim, v.text, v.supports, v.content]), [[added.id, "It greets", word === "hi", `said "${word}"`]]);
      assert.equal(row.trial, true);
      assert.equal(row.status, "success");
      assert.equal(typeof row.cost, "number");
      assert.deepEqual(row.runs[0], { workflow: "chat", runId: row.run }, "the work's root first");
      // Every turn comes home, a fresh sample's too.
      assert.deepEqual(row.transcripts?.map((t) => [t.runId, t.step, t.messages.length]), [[row.run, "chat/talk", 3]], JSON.stringify(row));
      assert.ok(cases.some((c) => c.id === (row.case as { id: string }).id), "the case as it is kept");
    }
    assert.deepEqual(samples.map((r) => r.branch ?? "main").sort(), ["main", "main", "terse", "terse"]);
    assert.ok(samples.every((r, i) => i === 0 || Number(samples[i - 1]!.run) > Number(r.run)), "newest first");

    // By branch, without the turns, and by page.
    assert.deepEqual((await read("?branch=terse")).samples.map((r) => [r.branch, r.transcripts]), [["terse", undefined], ["terse", undefined]]);
    assert.equal((await read("?branch=main")).samples.length, 2);
    const first = await read("?limit=3");
    assert.deepEqual([first.samples.length, first.next], [3, samples[2]!.run]);
    const rest = await read(`?limit=3&before=${first.next}`);
    assert.deepEqual([rest.samples.map((r) => r.run), rest.next], [[samples[3]!.run], undefined]);
    assert.equal((await strut.app.request("/workflows/chat/samples?limit=0")).status, 400);
  });

  it("the check on the assistant's one question is on Orchestrator, which every turn opens: the page under it carries none, and a boot retires the one it had", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    const view = (await trials.checks(ORCHESTRATOR_PAGE))!;
    assert.equal(view.byTree, true, "the pages under it are in its count");
    const fits = view.checks.find((c) => c.text.startsWith("Its question, when it asks one, fits the asker"))!;
    assert.ok(fits, JSON.stringify(view.checks.map((c) => c.text)));
    assert.equal(fits.speaker, SEED_SPEAKER);
    assert.deepEqual(
      fits.cases.map((c) => [c.workflow, String(c.input["prompt"]).slice(0, 20)]),
      [
        [ORCHESTRATOR_WORKFLOW, "I run a small bakery"],
        [ORCHESTRATOR_WORKFLOW, "Add Google sign-in t"],
      ],
    );
    const asking = (await trials.checks("Asking About Needs"))!;
    assert.deepEqual(asking.checks, [], "a turn opens it only when it chooses to: a check there judged few turns");
    assert.equal(asking.byTree, undefined, "nothing under it: its count is by its own wording");

    // A server that had the check on the page under it: the next boot hands the seeder that page's file, which
    // carries no block now, so the sentence there goes; its cases are the same nodes, the root's check's.
    await trials.seed([{ name: "Asking About Needs", claims: [{ text: fits.text, cases: fits.cases }] }], SEED_SPEAKER);
    const had = (await trials.checks("Asking About Needs"))!.checks;
    assert.deepEqual(had.map((c) => c.cases.map((x) => x.id)), [fits.cases.map((x) => x.id)]);
    await trials.seed([{ name: "Asking About Needs", claims: [] }], SEED_SPEAKER);
    assert.deepEqual((await trials.checks("Asking About Needs"))!.checks, []);
    assert.deepEqual(of(await trials.checks(ORCHESTRATOR_PAGE), fits.id).cases, fits.cases);
  });

  it("a page with pages under it counts its checks by the whole tree: an edit under it starts a fresh count, and a run is still judged once a page version", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    const [tone, greeting] = await backend.nodes.writeMany([
      { type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } },
      { type: "Concept", data: { name: "Greeting", description: "how a reply opens", docs: "Say hello." } },
    ]);
    await backend.edges.write({ edge: "PARENT_OF", source_ref_id: tone!.ref_id, target_ref_id: greeting!.ref_id });
    await strut.workspace.publishWorkflowByContent(
      "greeter",
      ["name: greeter", "steps:", "  - id: page", "    type: context/concept", "    config: { name: Tone, frame: false }", "  - id: result", "    type: pack", '    config: { text: "{{ page.text }}" }', ""].join("\n"),
    );
    const added = ok(await trials.addCheck({ concept: "Tone", text: POLITE }, asAdmin("ada")));
    ok(await trials.setCases({ claim: added.id, cases: [{ workflow: "greeter", input: {} }] }));
    assert.equal((await trials.checks("Greeting"))!.byTree, undefined, "a page with nothing under it counts by its own wording");

    ok(await trials.trial({ claim: added.id, n: 2 }));
    const first = await settled(strut, "Tone");
    assert.equal(first.byTree, true);
    assert.deepEqual(of(first, added.id).samples.map((s) => s.supports), [true, true]);
    assert.equal(of(first, added.id).status, "supported");

    // A page under it is reworded: the page's own version holds only the names and descriptions under it, so it
    // stays; the tree's moves, and the count starts again.
    await backend.nodes.update(greeting!.ref_id, { set: { docs: "Say hi." } });
    const edited = (await trials.checks("Tone"))!;
    assert.equal(edited.version, first.version);
    assert.notEqual(edited.treeVersion, first.treeVersion);
    assert.deepEqual(of(edited, added.id).samples, [], "verdicts on the old wording under it no longer count");
    assert.equal(of(edited, added.id).status, "stale");

    // Judging is NOT by tree: the standard check is `on_change`, once a page version, so an ordinary run on the same
    // page is not judged again however the pages under it changed. A check on a root never judges every turn.
    const before = judged;
    const plain = await strut.run("greeter", {});
    const quiet = await strut.verifier!.verifyRun("greeter", plain.runId);
    assert.deepEqual(quiet.checks.filter((c) => c.claimId === added.id).map((c) => c.lastVerify), [{ skipped: "policy" }]);
    assert.equal(judged, before);

    // The words under it back as they were: the same tree, and the trials' verdicts on it count again.
    await backend.nodes.update(greeting!.ref_id, { set: { docs: "Say hello." } });
    assert.deepEqual(of(await trials.checks("Tone"), added.id).samples.map((s) => s.run), of(first, added.id).samples.map((s) => s.run));

    // The page itself is reworded: the next ordinary run is judged, its verdict records the tree it was judged
    // under (its read recorded none), and it counts.
    await backend.nodes.update(tone!.ref_id, { set: { docs: "Be polite, always." } });
    const next = await strut.run("greeter", {});
    const ran = await strut.verifier!.verifyRun("greeter", next.runId);
    assert.deepEqual(ran.checks.filter((c) => c.claimId === added.id).map((c) => c.lastVerify), [{ ran: true }]);
    assert.equal(judged, before + 1);
    const now = (await trials.checks("Tone"))!;
    assert.deepEqual(of(now, added.id).samples.map((s) => [s.run, s.supports, s.trial]), [[next.runId, true, undefined]]);
    assert.equal(of(now, added.id).status, "supported");
  });

  it("a job's case runs as a job of its own, closed once its sample is judged, and what the job held is let go", async () => {
    // A tool that holds something past its run, as a pod is held, and the step that lets it go.
    const released: Array<{ job?: string; pod: string }> = [];
    const hold = defineStep({
      type: "trialtest/hold",
      input: z.object({}),
      output: z.any(),
      async run(_cfg, ctx: StepContext) {
        await (ctx.services as { jobs: JobsCapability }).jobs.hold(ctx.job!, { id: "pod", kind: "pod", release: { type: "trialtest/release", input: { pod: `pod-of-${ctx.job}` } } });
        return { job: ctx.job };
      },
    });
    const release = defineStep({
      type: "trialtest/release",
      input: z.object({ pod: z.string() }),
      output: z.any(),
      async run(cfg, ctx: StepContext) {
        released.push({ ...(ctx.job ? { job: ctx.job } : {}), pod: cfg.pod });
        return {};
      },
    });
    const strut = await boot([hold, release] as AnyStepDef[]);
    const trials = trialsOf(strut);
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } }]);
    // A job's workflow, by its name: it reads the page, holds something, and answers.
    await strut.workspace.publishWorkflowByContent(
      "job",
      ["name: job", "steps:", "  - id: page", "    type: context/concept", "    config: { name: Tone, frame: false }", "  - id: hold", "    type: trialtest/hold", "  - id: result", "    type: pack", '    config: { text: "{{ page.text }}" }', ""].join("\n"),
    );
    const added = ok(await trials.addCheck({ concept: "Tone", text: POLITE }, asAdmin("ada")));
    const [setup] = ok(await trials.setCases({ claim: added.id, cases: [{ workflow: "job", input: { prompt: "Set it up so a person can click through." } }] })).cases;

    ok(await trials.trial({ claim: added.id, n: 2 }));
    const view = await settled(strut, "Tone");
    const samples = of(view, added.id).samples;
    assert.deepEqual(samples.map((s) => [s.supports, s.case]), [[true, setup!.id], [true, setup!.id]], JSON.stringify(view.problem));
    const jobs: string[] = [];
    for (const s of samples) {
      const summary = (await store.getRunSummary("job", s.run))!;
      assert.match(summary.job ?? "", /^trial-/, "each sample is a job of its own");
      assert.deepEqual(summary.trial, { case: setup!.id, claims: [added.id] });
      assert.equal(s.ms, summary.durationMs, "its run's time, read after its job is gone");
      assert.equal(s.cost, 0, "nothing in it called a model");
      jobs.push(summary.job!);
      const root = jobRoot(dir, summary.job!);
      assert.ok(!existsSync(root) && !existsSync(`${root}.json`), "the job is gone once judged");
    }
    assert.notEqual(jobs[0], jobs[1]);
    assert.deepEqual(released.map((r) => r.pod).sort(), jobs.map((j) => `pod-of-${j}`).sort(), "what each job held was let go");

    // Reworded, the claim keeps the cases it is tested by.
    const reworded = await new ClaimsWriter(backend, strut.claims!).editClaim(added.id, `${POLITE} and kind`);
    const now = (await trials.checks("Tone"))!;
    assert.deepEqual(of(now, reworded.id).cases.map((c) => c.id), [setup!.id]);
  });

  it("a past job is a case: its first turn, run again seeing only the jobs from before it was asked", async () => {
    // What a job's lookups show the turn (job/list, job/get).
    const look = defineStep({
      type: "trialtest/look",
      input: z.object({}),
      output: z.any(),
      async run(_cfg, ctx: StepContext) {
        const jobs = (ctx.services as { jobs: JobsCapability }).jobs;
        return { listed: (await jobs.list!()).jobs.map((j) => j.job), original: !!(await jobs.get!("original")), cut: ctx.trial?.cut };
      },
    });
    const strut = await boot([look] as AnyStepDef[]);
    const trials = trialsOf(strut);
    const jobs = (strut.services as unknown as { jobs: JobsCapability }).jobs;
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } }]);
    await strut.workspace.publishWorkflowByContent(
      "job",
      ["name: job", "steps:", "  - id: page", "    type: context/concept", "    config: { name: Tone, frame: false }", "  - id: look", "    type: trialtest/look", "  - id: result", "    type: pack", '    config: { text: "{{ page.text }}", look: "{{ look }}" }', ""].join("\n"),
    );
    const tick = () => new Promise((r) => setTimeout(r, 5));
    // One job before, the job a person asked for, and one after.
    await jobs.recordRun!("earlier", { workflow: "job", runId: "r-earlier" });
    await tick();
    await jobs.recordRun!("original", { workflow: "job", runId: "r-original" });
    await store.append("job", "r-original", { type: "run.start", runId: "r-original", workflow: "job", ts: new Date().toISOString(), input: { prompt: "Plan a cake order form.", kind: "Plan", session: "original" } } as never);
    await tick();
    await jobs.recordRun!("later", { workflow: "job", runId: "r-later" });

    const added = ok(await trials.addCheck({ concept: "Tone", text: POLITE }, asAdmin("ada")));
    const [made] = ok(await trials.setCases({ claim: added.id, fromJobs: ["original"] })).cases;
    const original = (await readJobRecord(jobRoot(dir, "original")))!;
    assert.deepEqual([made!.workflow, made!.input, made!.cut], ["job", { prompt: "Plan a cake order form.", kind: "Plan" }, original.createdAt], "its request, without the job's own thread, as of when it was asked");
    assert.match((await trials.setCases({ claim: added.id, fromJobs: ["nope"] }) as { error: string }).error, /no job "nope"/);
    assert.deepEqual(ok(await trials.setCases({ claim: added.id, fromJobs: ["original"] })).cases.map((c) => c.id), [made!.id], "the same job again is the same case");

    ok(await trials.trial({ claim: added.id, n: 1 }));
    const [sample] = of(await settled(strut, "Tone"), added.id).samples;
    assert.equal(sample?.case, made!.id);
    const summary = (await store.getRunSummary("job", sample!.run))!;
    assert.equal(summary.trial?.cut, made!.cut);
    const end = (await store.getRunEvents("job", sample!.run)).find((e) => e.type === "step.end" && e.path === "job/look") as { output?: { listed: string[]; original: boolean; cut?: string } } | undefined;
    const seen = end?.output;
    assert.equal(seen?.cut, made!.cut);
    assert.equal(seen?.original, false, "the job being tested is not there");
    assert.deepEqual(seen?.listed.sort(), ["earlier", summary.job!].sort(), "the job from before, and its own");
  });

  it("a run of a past job's case writes and publishes nothing, by whichever door, and is told why; an ordinary run does, and so does a test of anything else", async () => {
    const strut = await boot(null);
    const { jobs, authoring } = strut.services as unknown as { jobs: JobsCapability; authoring: AuthoringCapability };
    /** What a run on `job` is answered by one step, launched as a trial is. */
    const ask = async (type: string, config: object, job: string, trial: object | undefined): Promise<any> => {
      const r = await strut.run(flow("ask", { input: z.any(), steps: [step("s", type, config)] }), {}, { job, ...(trial ? { trial: trial as never } : {}) });
      return r.status === "success" ? r.output : r.error?.message;
    };
    const yaml = (name: string, text: string) => `name: ${name}\nsteps:\n  - id: result\n    type: pack\n    config: { text: "${text}" }\n`;
    // A workflow that writes a page: what a test may be OF, and a job may run.
    await strut.workspace.publishWorkflowByContent("noter", `name: noter\ninput:\n  name: { type: string }\nsteps:\n  - id: note\n    type: graph/create-node\n    config:\n      node_type: Concept\n      node_data: { name: "{{ input.name }}", description: noted, docs: Noted. }\n`);
    const code = (type: string) => `import { z, defineStep } from "strut";\nexport default defineStep({ type: "${type}", input: z.object({}), output: z.any(), async run() { return 1; } });\n`;
    const REFUSED = /this run is a test of a past job, so nothing is written or published\..* Say in your reply what you would have written or published/;
    const page = (name: string) => backend.reader.getNodeByKey("Concept", `concept-${name.toLowerCase()}`);
    const active = async (name: string) => (await strut.workspace.getWorkflowMetadata(name))?.active;

    const started = new Date().toISOString();
    const kinds = { Replay: { case: "c1", claims: [], cut: started }, Trial: { case: "c2", claims: [] }, Live: undefined };
    for (const [kind, trial] of Object.entries(kinds)) {
      const low = kind.toLowerCase();
      const job = `job-${low}`;
      await jobs.recordRun!(job, { workflow: "job", runId: `r-${low}` });
      await strut.workspace.publishWorkflowByContent(`greet-${low}`, yaml(`greet-${low}`, "One."));
      await strut.workspace.publishWorkflowByContent(`greet-${low}`, yaml(`greet-${low}`, "Two."));
      const call = (type: string, config: object) => ask(type, config, job, trial);
      const doors: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
        ["a write by meta/run-step", () => call("meta/run-step", { type: "graph/create-node", config: { node_type: "Concept", node_data: { name: `${kind}Step`, description: "noted", docs: "Noted." } } }), () => page(`${kind}Step`)],
        ["a write by meta/run-workflow", () => call("meta/run-workflow", { name: "noter", input: { name: `${kind}Flow` } }), () => page(`${kind}Flow`)],
        ["a write by the step itself", () => call("graph/create-node", { node_type: "Concept", node_data: { name: `${kind}Node`, description: "noted", docs: "Noted." } }), () => page(`${kind}Node`)],
        ["meta/publish-workflow", () => call("meta/publish-workflow", { name: `made-${low}`, yaml: yaml(`made-${low}`, "Hi.") }), async () => (await active(`made-${low}`)) === "v1"],
        ["meta/edit-workflow", () => call("meta/edit-workflow", { name: `greet-${low}`, edits: [{ old: "Two.", new: "Three." }] }), async () => (await active(`greet-${low}`)) === "v3"],
        ["meta/set-active-version", () => call("meta/set-active-version", { kind: "workflow", name: `greet-${low}`, version: "v1" }), async () => (await active(`greet-${low}`)) === "v1"],
        ["meta/create-step", () => call("meta/create-step", { name: `made/${low}`, code: code(`made/${low}`) }), async () => (await strut.workspace.getStepMetadata(`made/${low}`))?.active === "v1"],
        ["meta/edit-step", () => call("meta/edit-step", { type: `made/${low}`, code: code(`made/${low}`).replace("return 1", "return 2") }), async () => (await strut.workspace.getStepMetadata(`made/${low}`))?.active === "v2"],
        ["a claim on a live workflow", () => call("meta/add-claim", { subjects: [{ kind: "workflow", name: `made-${low}` }], text: `It is ${low}.`, checks: [{ type: "pack", config: { supports: true, content: "yes" } }] }), async () => JSON.stringify(await authoring.listClaims({ kind: "workflow", name: `made-${low}` })).includes(`It is ${low}.`)],
      ];
      for (const [what, door, there] of doors) {
        const said = JSON.stringify(await door()) ?? "";
        if (kind === "Replay") {
          assert.match(said, REFUSED, `${kind}: ${what}`);
          assert.ok(!(await there()), `${kind}: ${what}: nothing is there`);
        } else {
          assert.doesNotMatch(said, /past job/, `${kind}: ${what}`);
          assert.ok(await there(), `${kind}: ${what}: ${said}`);
        }
      }
      // Its own job's contract is the run's to write, in a replay too.
      const check = { type: "pack", config: { supports: true, content: "yes" } };
      const mine = await call("meta/add-claim", { subjects: [{ kind: "job", name: job }], text: "The page shows.", checks: [check] });
      assert.ok(mine.ok, JSON.stringify(mine));
      assert.ok((await call("meta/add-check", { claim: mine.id, check })).ok);
    }
    // A claim about something live is not its own by being asked by id, nor put on its job (an app that lands: src/job-case.test.ts).
    const { claims } = (await authoring.listClaims({ kind: "workflow", name: "made-live" })) as { claims: Array<{ id: string }> };
    const appDir = join(jobRoot(dir, "job-replay"), "app");
    await mkdir(appDir, { recursive: true });
    for (const [type, config] of [
      ["meta/edit-claim", { id: claims[0]!.id, text: "Never." }],
      ["meta/retire-claim", { id: claims[0]!.id }],
      ["meta/attach-claim", { id: claims[0]!.id, subject: { kind: "job", name: "job-replay" } }],
      ["meta/verify-job", { job: "job-live" }],
      ["app/publish", { path: appDir, name: "never" }],
    ] as const) {
      assert.match(JSON.stringify(await ask(type, config, "job-replay", kinds.Replay)), REFUSED, type);
    }
  });

  it("a sealed check with a root is judged though its runs never open the page, which their logs do not name", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "Rubric", description: "what the graders look for", docs: "Be polite." } }]);
    await strut.workspace.publishWorkflowByContent("shrug", ["name: shrug", "steps:", "  - id: result", "    type: pack", '    config: { text: "Hi." }', ""].join("\n"));
    const graded = ok(await trials.addCheck({ concept: "Rubric", text: POLITE, sealed: true }, asAdmin("ada")));
    ok(await trials.setCases({ claim: graded.id, cases: [{ workflow: "shrug", input: {} }] }));
    ok(await trials.trial({ claim: graded.id, n: 2, root: "Rubric" }));
    await settled(strut, "Rubric");
    const view = (await trials.checks("Rubric", { includeSealed: true }))!;
    assert.deepEqual([view.problem, view.unopened], [undefined, undefined]);
    const runs = await store.listRuns("shrug");
    assert.deepEqual(of(view, graded.id).samples.map((s) => s.run).sort(), runs.sort(), "both samples judged");
    assert.equal(runs.length, 2);
    for (const r of runs) assert.doesNotMatch(JSON.stringify(await store.getRunEvents("shrug", r)), new RegExp(`Rubric|${graded.id}`));
  });

  it("a past job's case reads the graph as it was then, but for the pages its test is about", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    const jobs = (strut.services as unknown as { jobs: JobsCapability }).jobs;
    const page = async (name: string) => (await backend.nodes.write({ type: "Concept", data: { name, description: `${name}, described`, docs: "Be polite." } })).ref_id;
    const get = (id: string, name: string) => [`  - id: ${id}`, "    type: graph/graph-get", `    config: { node_type: Concept, name: ${name}, children: PARENT_OF }`];
    await strut.workspace.publishWorkflowByContent(
      "job",
      ["name: job", "steps:", ...get("root", "Tone"), ...get("since", "Since"), ...get("added", "Added"), "  - id: page", "    type: context/concept", "    config: { name: Tone, frame: false }", "  - id: result", "    type: pack", '    config: { text: "{{ page.text }}" }', ""].join("\n"),
    );
    const tone = await page("Tone");
    await new Promise((r) => setTimeout(r, 5));
    await jobs.recordRun!("original", { workflow: "job", runId: "r-original" });
    await store.append("job", "r-original", { type: "run.start", runId: "r-original", workflow: "job", ts: new Date().toISOString(), input: { prompt: "Plan a cake order form." } } as never);
    await new Promise((r) => setTimeout(r, 5));
    // Made since, under the page from before.
    await backend.edges.write({ edge: "PARENT_OF", source_ref_id: tone, target_ref_id: await page("Since") });
    const names = (v: unknown) => (typeof v === "string" ? v : ((v as { children?: Array<{ name: string }> }).children ?? []).map((c) => c.name).sort());
    /** What a run's reads answered: the pages under the root, and each of the two others, there or not. */
    const reads = async (run: string) => {
      const ends = (await store.getRunEvents("job", run)).filter((e) => e.type === "step.end") as Array<{ path?: string; output?: unknown }>;
      const at = (id: string) => ends.find((e) => e.path === `job/${id}`)!.output;
      return { under: names(at("root")), since: typeof at("since") !== "string", added: typeof at("added") !== "string" };
    };

    const polite = ok(await trials.addCheck({ concept: "Tone", text: POLITE }, asAdmin("ada")));
    ok(await trials.setCases({ claim: polite.id, fromJobs: ["original"] }));
    ok(await trials.trial({ claim: polite.id, n: 1 }));
    const [sample] = of(await settled(strut, "Tone"), polite.id).samples;
    assert.deepEqual(await reads(sample!.run), { under: [], since: false, added: false }, "neither the page made since nor the link to it");

    // A test that adds a page: the side with it reads it, and not the other one made since.
    const made = ok(await trials.test({ root: "Tone", changes: [{ concept: "Added", docs: "Be polite and brief.", description: "how long replies are", parent: "Tone" }], n: 1 }));
    await settled(strut, "Tone");
    const t = (await trials.checks("Tone"))!.tests.find((x) => x.id === made.test)!;
    const on = async (side: typeof t.page) => reads(side.samples[polite.id]![0]!.run);
    assert.deepEqual([await on(t.page), await on(t.change)], [{ under: [], since: false, added: false }, { under: ["Added"], since: false, added: true }]);

    // A check on the page made since, the job its case: the page is what it tests.
    const later = ok(await trials.addCheck({ concept: "Since", text: POLITE }, asAdmin("ada")));
    ok(await trials.setCases({ claim: later.id, fromJobs: ["original"] }));
    ok(await trials.trial({ claim: later.id, n: 1 }));
    await settled(strut, "Since");
    const runs = await Promise.all((await store.listRuns("job")).map((r) => store.getRunSummary("job", r)));
    const about = runs.find((r) => r?.trial?.pages?.includes("Since"))!;
    assert.deepEqual([...about.trial!.pages!].sort(), ["Since", "Tone"], "the pages the checks of this case are on");
    assert.deepEqual(await reads(about.runId), { under: ["Since"], since: true, added: false });
  });

  it("a past job's case reads the pages that job read as they are now, no other made since, and only the runs of then and its own", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    const jobs = (strut.services as unknown as { jobs: JobsCapability }).jobs;
    const page = async (name: string, docs: string) => (await backend.nodes.write({ type: "Concept", data: { name, docs } })).ref_id;
    const step = (id: string, type: string, config: Record<string, unknown>) => ({ id, type, config });
    const [before, original] = [String(Date.parse("2026-01-01T00:00:00.000Z")), String(Date.now())];
    // Begun a minute before the job, and waiting still when the job was asked.
    const waiting = String(Date.parse("2026-01-01T23:59:00.000Z"));
    await strut.workspace.publishWorkflowByContent(
      "job",
      JSON.stringify({
        name: "job",
        steps: [
          step("tone", "context/concept", { name: "Tone", frame: false }),
          step("rules", "context/concept", { name: "Rules", frame: false }),
          step("shipped", "graph/graph-get", { node_type: "Concept", name: ORCHESTRATOR_PAGE }),
          step("shippedText", "context/concept", { name: ORCHESTRATOR_PAGE, frame: false }),
          step("list", "meta/list-runs", { name: "job" }),
          step("then", "meta/get-run", { name: "job", runId: before }),
          step("answer", "meta/get-run", { name: "job", runId: original }),
          step("scan", "meta/search-runs", { name: "job", pattern: "cake order" }),
          step("named", "meta/search-runs", { name: "job", pattern: "cake order", runIds: [original, before] }),
          step("mine", "run/list", { workflow: "job" }),
          step("late", "meta/search-runs", { name: "job", pattern: "said afterwards", runIds: [waiting] }),
          step("log", "run/events", { workflow: "job", runId: waiting }),
          step("state", "run/get", { workflow: "job", runId: waiting }),
          step("result", "pack", { text: "{{ tone.text }} {{ rules.text }}" }),
        ],
      }),
    );
    // A run from before, and the job: on a graph since rebuilt, so every page here is dated after it.
    const ask = (runId: string, ts: string, prompt: string) => store.append("job", runId, { type: "run.start", runId, workflow: "job", path: "job", ts, input: { prompt } } as never);
    await ask(before, "2026-01-01T00:00:00.000Z", "Say hello.");
    await ask(waiting, "2026-01-01T23:59:00.000Z", "Wait for the baker.");
    await store.append("job", waiting, { type: "step.end", path: "job/result", stepType: "pack", ts: "2026-01-02T00:00:02.000Z", output: { text: "said afterwards" } } as never);
    await store.finalize("job", waiting, { runId: waiting, workflow: "job", status: "success", startedAt: "2026-01-01T23:59:00.000Z", finishedAt: "2026-01-02T00:00:03.000Z", durationMs: 63_000, output: { text: "said afterwards" } } as never);
    await ask(original, "2026-01-02T00:00:00.000Z", "Plan a cake order form.");
    await store.append("job", original, { type: "step.end", path: "job/rules", stepType: "context/concept", ts: "2026-01-02T00:00:01.000Z", nodes: [{ ref_id: "of-the-old-graph", node_type: "Concept", name: "Rules" }], output: { text: "the cake order form, planned" } } as never);
    await jobs.recordRun!("original", { workflow: "job", runId: original });
    await page("Tone", "Be polite.");
    await page("Rubric", "What the graders look for.");
    const rules = await page("Rules", "Reply in one line.");

    const polite = ok(await trials.addCheck({ concept: "Tone", text: POLITE }, asAdmin("ada")));
    const graded = ok(await trials.addCheck({ concept: "Rubric", text: `${POLITE}, says the grader`, sealed: true }, asAdmin("ada")));
    const [made] = ok(await trials.setCases({ claim: polite.id, fromJobs: ["original"] })).cases;
    ok(await trials.setCases({ claim: graded.id, fromJobs: ["original"] }));
    assert.deepEqual([made!.cut, made!.read], ["2026-01-02T00:00:00.000Z", ["Rules"]]);

    const reads = async (run: string) => {
      const events = await store.getRunEvents("job", run);
      const at = (id: string) => (events.find((e) => e.type === "step.end" && e.path === `job/${id}`) as { output?: any } | undefined)?.output;
      return { rules: at("rules").text, shipped: at("shipped"), shippedText: at("shippedText").text, list: at("list").runs.map((r: any) => r.runId).sort(), then: !at("then").error, answer: at("answer").error, scan: at("scan").matches.map((m: any) => m.runId), named: at("named").matches.map((m: any) => m.runId), mine: at("mine").map((r: any) => r.runId).sort(), late: at("late").matches, log: at("log").map((e: any) => e.type), state: at("state"), row: at("mine").find((r: any) => r.runId === waiting), start: JSON.stringify(events.find((e) => e.type === "run.start")) };
    };
    const held = async (run: string, pages: string[]) => {
      const r = await reads(run);
      assert.equal(r.rules, "Reply in one line.", "today's words of a page the job read");
      assert.match(r.shipped, /not found/, "a page strut ships, here since");
      assert.equal(r.shippedText, "");
      assert.deepEqual([r.list, r.mine, r.then], [[before, waiting, run].sort(), [before, waiting, run].sort(), true], "the runs from before, and its own");
      assert.deepEqual([r.late, r.log], [[], ["run.start"]], "a run still going then, as it was then");
      assert.deepEqual([r.state.status, r.row.status], ["running", "running"]);
      assert.doesNotMatch(JSON.stringify([r.state, r.row]), /afterwards|finishedAt/);
      assert.match(r.answer, /not found/, "the job's own run, and its answer");
      // Its own log holds the request too: the case's input.
      assert.deepEqual([[...new Set(r.scan)], [...new Set(r.named)]], [[run], []]);
      assert.deepEqual(((await store.getRunSummary("job", run))!.trial!.pages ?? []).sort(), pages);
      assert.doesNotMatch(r.start, /Rubric/, "nothing names the sealed check's page");
    };
    ok(await trials.trial({ claim: polite.id, n: 1 }));
    const view = await settled(strut, "Tone");
    const [sample] = of(view, polite.id).samples;
    assert.ok(sample, JSON.stringify(view.problem));
    await held(sample.run, ["Rules", "Tone"]);
    // A sealed check's own trial, with the page it is on as its root.
    const ranBefore = await store.listRuns("job");
    ok(await trials.trial({ claim: graded.id, n: 1, root: "Rubric" }));
    await settled(strut, "Rubric");
    const [own] = (await store.listRuns("job")).filter((r) => !ranBefore.includes(r));
    assert.doesNotMatch((await reads(own!)).start, /Rubric/);

    // Gone, on either side of a test: no sample runs, and the page it was for says why.
    await backend.nodes.deleteNode(rules);
    const ran = (await store.listRuns("job")).length;
    ok(await trials.trial({ claim: polite.id, n: 2 }));
    assert.match((await settled(strut, "Tone")).problem ?? "", /2 of 2 samples have no verdict: the job read the page "Rules", which is no longer here/);
    ok(await trials.test({ concept: "Tone", docs: "Be polite and brief.", n: 1 }));
    assert.match((await settled(strut, "Tone")).problem ?? "", /the job read the page "Rules"/);
    assert.equal((await store.listRuns("job")).length, ran, "none was started");

    // A case from before `read` was kept: a page of its that may be the job's own work is not shown as it is now, nor left out unsaid.
    ok(await trials.setCases({ claim: polite.id, cases: [{ workflow: "job", input: { prompt: "Plan it." }, cut: made!.cut!, pages: ["Tone", "Rubric"] }] }));
    ok(await trials.trial({ claim: polite.id, n: 1 }));
    assert.match((await settled(strut, "Tone")).problem ?? "", /does not say which pages the job read, and "Rubric" may be one that was made since: keep the job as a test again/);
    assert.equal((await store.listRuns("job")).length, ran);
  });

  it("a job kept as a test is a case on every check of the pages it used, once, and what it should have done a check of its own", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    const jobs = (strut.services as unknown as { jobs: JobsCapability }).jobs;
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } }]);
    await strut.workspace.publishWorkflowByContent("job", ["name: job", "steps:", "  - id: result", "    type: pack", '    config: { text: "ok" }', ""].join("\n"));
    const polite = ok(await trials.addCheck({ concept: "Tone", text: POLITE }, asAdmin("ada")));
    const brief = ok(await trials.addCheck({ concept: "Tone", text: "The reply is brief" }, asAdmin("ada")));
    await jobs.recordRun!("ann-job", { workflow: "job", runId: "r-ann", actor: "ann" });
    await store.append("job", "r-ann", { type: "run.start", runId: "r-ann", workflow: "job", ts: new Date().toISOString(), input: { prompt: "Write the welcome email.", session: "ann-job" } } as never);

    const kept = ok(await trials.keepJob({ job: "ann-job", concepts: ["Tone", "Nowhere"] }, asAdmin("ann")));
    assert.deepEqual(kept.pages, [{ concept: "Tone", checks: 2 }, { concept: "Nowhere", checks: 0 }]);
    const view = (await trials.checks("Tone"))!;
    for (const id of [polite.id, brief.id]) assert.deepEqual(of(view, id).cases.map((c) => c.id), [kept.case], "on every check of the page");
    assert.deepEqual(of(view, polite.id).cases[0]!.input, { prompt: "Write the welcome email." }, "its request, without the job's own thread");
    assert.ok(of(view, polite.id).cases[0]!.cut, "seen as of when it was asked");

    // Kept again: the same case, nothing more.
    assert.equal(ok(await trials.keepJob({ job: "ann-job", concepts: ["Tone"] }, asAdmin("ann"))).case, kept.case);
    assert.equal(of((await trials.checks("Tone"))!, polite.id).cases.length, 1);
    assert.equal(of((await trials.checks("Tone"))!, polite.id).cases[0]!.pages, undefined, "its turn read no page");
    // Kept again once its turn shows a page it read (as a job kept before
    // cases knew them): the case learns it.
    await store.append("job", "r-ann", { type: "step.end", runId: "r-ann", path: "job/page", stepType: "context/concept", ts: new Date().toISOString(), nodes: [{ ref_id: "c-tone", node_type: "Concept", name: "Tone" }] } as never);
    assert.equal(ok(await trials.keepJob({ job: "ann-job", concepts: ["Tone"] }, asAdmin("ann"))).case, kept.case);
    assert.deepEqual(of((await trials.checks("Tone"))!, polite.id).cases.map((c) => [c.id, c.pages]), [[kept.case, ["Tone"]]]);

    // What it should have done: a check of its own, this job its first case.
    const ruled = ok(await trials.keepJob({ job: "ann-job", concepts: ["Tone"], rule: { concept: "Tone", text: "It greets the person by name" } }, asAdmin("ann")));
    assert.deepEqual(of((await trials.checks("Tone"))!, ruled.rule!).cases.map((c) => c.id), [kept.case]);
    assert.deepEqual(ruled.pages, [{ concept: "Tone", checks: 3 }]);
    assert.match((await trials.keepJob({ job: "nope", concepts: ["Tone"] }, asAdmin("ann")) as { error: string }).error, /no job "nope"/);

    // A full rule keeps its newest 20: the job kept now goes in, the oldest goes out.
    const twenty = Array.from({ length: 20 }, (_, i) => ({ workflow: "job", input: { prompt: `Older request ${i}.` } }));
    const full = ok(await trials.setCases({ claim: brief.id, cases: twenty })).cases;
    await jobs.recordRun!("bo-job", { workflow: "job", runId: "r-bo", actor: "bo" });
    await store.append("job", "r-bo", { type: "run.start", runId: "r-bo", workflow: "job", ts: new Date().toISOString(), input: { prompt: "Write the goodbye email." } } as never);
    const newer = ok(await trials.keepJob({ job: "bo-job", concepts: ["Tone"] }, asAdmin("bo")));
    const now = of((await trials.checks("Tone"))!, brief.id).cases.map((c) => c.id);
    assert.equal(now.length, 20);
    assert.ok(!now.includes(full[0]!.id), "the oldest let go");
    assert.deepEqual([now[0], now.at(-1)], [full[1]!.id, newer.case], "the rest kept in order, the newest last");

    // Adding past jobs to a full rule does the same. (A case is as old as when
    // it was first written: this one, written above, is listed among the first.)
    const added = ok(await trials.setCases({ claim: brief.id, fromJobs: ["ann-job"] })).cases.map((c) => c.id);
    assert.deepEqual([added.length, added.includes(full[1]!.id), added.includes(kept.case)], [20, false, true]);
  });

  it("a chat's page cards are one test: waiting, the page now against them applied; accepted, the page before them against the page now", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } }]);
    await strut.workspace.publishWorkflowByContent(
      "job",
      ["name: job", "steps:", "  - id: page", "    type: context/concept", "    config: { name: Tone, frame: false }", "  - id: result", "    type: pack", '    config: { text: "{{ page.text }}" }', ""].join("\n"),
    );
    const added = ok(await trials.addCheck({ concept: "Tone", text: POLITE }, asAdmin("ada")));
    ok(await trials.setCases({ claim: added.id, cases: [{ workflow: "job", input: { prompt: "Say hello." } }] }));
    const tone = (await trials.checks("Tone"))!.ref_id;
    const proposals = (strut.services as unknown as { proposals: import("../proposals.js").ProposalsCapability }).proposals;
    // The chat's one card: an edit Jamie proposed in its turn.
    const card = await proposals.propose({
      step: "knowledge/edit-page",
      input: { ref_id: tone, edits: [{ old: "Be polite.", new: "Be polite and brief." }] },
      title: "Edit page: Tone",
      by: { workflow: "orchestrator", runId: "r-chat", path: "orchestrator/turn", session: "ann/chat-1", actor: "ann" },
    });
    const sides = async (test: string) => {
      const t = (await trials.checks("Tone"))!.tests.find((x) => x.id === test)!;
      return { now: t.page.docs, other: t.change.docs, tried: t.tried };
    };

    // Waiting: the page as it is, against the page with the card applied.
    const waiting = ok(await trials.test({ conversation: "ann/chat-1", n: 1 }));
    assert.deepEqual(await sides(waiting.test), { now: "Be polite.", other: "Be polite and brief.", tried: "change" });
    await settled(strut, "Tone");

    // Accepted: the page has it now, so the test is the page before it against the page now.
    await proposals.decide!(card.id, { action: "accept", by: "ann" });
    assert.equal((await proposals.get(card.id))?.status, "applied");
    assert.equal((await trials.checks("Tone"))!.docs, "Be polite and brief.");
    const accepted = ok(await trials.test({ conversation: "ann/chat-1", n: 1 }));
    assert.deepEqual(await sides(accepted.test), { now: "Be polite and brief.", other: "Be polite.", tried: "page" }, "the change is what is in use: the page now is the side tried");
    await settled(strut, "Tone");

    assert.match((await trials.test({ conversation: "bo/nothing", n: 1 }) as { error: string }).error, /has no page change waiting or accepted/);
  });

  it("a chat's change to a page under another is tested on the whole tree, and the test lists every rule in it, not only the root's", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    await backend.nodes.writeMany([
      { type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } },
      { type: "Concept", data: { name: "Brevity", description: "how long replies are", docs: "Keep it short." } },
    ]);
    const ref = async (name: string) => (await trials.checks(name))!.ref_id;
    await backend.edges.writeMany([{ edge: "PARENT_OF", source_ref_id: await ref("Tone"), target_ref_id: await ref("Brevity") }]);
    // The page under the root is what the work reads, so its check judges it.
    await strut.workspace.publishWorkflowByContent("job", ["name: job", "steps:", "  - id: page", "    type: context/concept", "    config: { name: Brevity, frame: false }", "  - id: result", "    type: pack", '    config: { text: "{{ page.text }}" }', ""].join("\n"));
    const short = ok(await trials.addCheck({ concept: "Brevity", text: "The reply is short" }, asAdmin("ada")));
    ok(await trials.setCases({ claim: short.id, cases: [{ workflow: "job", input: { prompt: "Say hello." } }] }));
    // A rule on the same page that no case is run for.
    const cheerful = ok(await trials.addCheck({ concept: "Brevity", text: "The reply is cheerful" }, asAdmin("ada")));
    const proposals = (strut.services as unknown as { proposals: import("../proposals.js").ProposalsCapability }).proposals;
    await proposals.propose({
      step: "knowledge/edit-page",
      input: { ref_id: await ref("Brevity"), edits: [{ old: "Keep it short.", new: "Keep it to one line." }] },
      title: "Edit page: Brevity",
      by: { workflow: "orchestrator", runId: "r-chat2", path: "orchestrator/turn", session: "ann/chat-2", actor: "ann" },
    });
    const made = ok(await trials.test({ conversation: "ann/chat-2", n: 1 }));
    assert.equal(made.batch.concept, "Tone", "tested on the tree, from its root");
    const t = (await trials.checks("Tone"))!.tests.find((x) => x.id === made.test)!;
    assert.deepEqual(t.claims?.map((c) => [c.text, c.concept]).sort(), [["The reply is cheerful", "Brevity"], ["The reply is short", "Brevity"]], "every rule under the root");
    await settled(strut, "Tone");
    // Its verdicts are on the page under the root, at that page's versions:
    // each side reads them by the runs it recorded.
    const judged = (await trials.checks("Tone"))!.tests.find((x) => x.id === made.test)!;
    assert.deepEqual([judged.page.samples[short.id]?.length, judged.change.samples[short.id]?.length], [1, 1], JSON.stringify(judged.page.samples));
    // Only the rules each case was run for count: a judge that judged the run
    // on another rule of a page it read counts on neither side.
    assert.deepEqual([judged.page.samples[cheerful.id]?.length ?? 0, judged.change.samples[cheerful.id]?.length ?? 0], [0, 0]);

    // Taken, then run again: the page now is the change, so the two swap
    // places, and each run still lands on the side it ran.
    ok(await trials.use({ test: made.test, by: "ada" }));
    ok(await trials.test({ test: made.test, n: 1 }));
    await settled(strut, "Tone");
    const after = (await trials.checks("Tone"))!.tests.find((x) => x.id === made.test)!;
    assert.equal(after.page.treeVersion, judged.change.treeVersion, "the change is the page now");
    assert.deepEqual([after.page.samples[short.id]?.length, after.change.samples[short.id]?.length], [2, 2], JSON.stringify(after));
    const read = async (samples: Array<{ run: string; workflow?: string }>) =>
      Promise.all(samples.map(async (x) => JSON.stringify((await trials.sample({ workflow: x.workflow ?? "job", run: x.run }))?.output ?? "")));
    for (const out of await read(after.page.samples[short.id]!)) assert.match(out, /one line/, "the page now's runs read the change");
    for (const out of await read(after.change.samples[short.id]!)) assert.match(out, /Keep it short/, "the other side's runs read the page before it");
  });

  it("a test runs the past jobs that read a page it changes, or the ones named for it, kept for running it again", async () => {
    const strut = await boot();
    const trials = trialsOf(strut);
    await backend.nodes.writeMany([
      { type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } },
      { type: "Concept", data: { name: "Brevity", description: "how long replies are", docs: "Keep it short." } },
    ]);
    const ref = async (name: string) => (await trials.checks(name))!.ref_id;
    await backend.edges.writeMany([{ edge: "PARENT_OF", source_ref_id: await ref("Tone"), target_ref_id: await ref("Brevity") }]);
    await strut.workspace.publishWorkflowByContent("job", ["name: job", "steps:", "  - id: page", "    type: context/concept", "    config: { name: Brevity, frame: false }", "  - id: result", "    type: pack", '    config: { text: "{{ page.text }}" }', ""].join("\n"));
    const polite = ok(await trials.addCheck({ concept: "Tone", text: "The reply is polite" }, asAdmin("ada")));
    const [rootOnly, both, byHand] = ok(
      await trials.setCases({
        claim: polite.id,
        cases: [
          { workflow: "job", input: { prompt: "Say hello." }, pages: ["Tone"] },
          { workflow: "job", input: { prompt: "Say bye." }, pages: ["Tone", "Brevity"] },
          { workflow: "job", input: { prompt: "Say hi." } },
        ],
      }),
    ).cases;
    assert.deepEqual(rootOnly!.pages, ["Tone"], "a case keeps the pages its job read");
    const changes = [{ concept: "Brevity", docs: "Keep it to one line." }];

    // A change to the page under the root: the job that read only the root cannot be changed by it.
    const made = ok(await trials.test({ root: "Tone", changes, n: 1 }));
    assert.deepEqual(made.cases.map((c) => c.id).sort(), [both!.id, byHand!.id].sort(), "the one that read the changed page, and the one written by hand");
    assert.equal(made.skipped, 1);
    assert.equal(made.cases.find((c) => c.id === both!.id)?.request, "Say bye.");
    await settled(strut, "Tone");
    // The one written by hand learned what its runs read (the page under the
    // root, never the root): a change to the root alone skips it now.
    const learned = (await trials.checks("Tone"))!.checks.find((c) => c.id === polite.id)!.cases;
    assert.deepEqual(learned.find((c) => c.id === byHand!.id)?.pages, ["Brevity"]);
    assert.deepEqual(learned.find((c) => c.id === rootOnly!.id)?.pages, ["Tone"], "one not run keeps its own");
    const rooted = ok(await trials.test({ root: "Tone", changes: [{ concept: "Tone", docs: "Be kind." }], n: 1 }));
    assert.deepEqual(rooted.cases.map((c) => c.id).sort(), [rootOnly!.id, both!.id].sort());
    assert.equal(rooted.skipped, 1);
    await settled(strut, "Tone");

    // Named: those alone, for this test, kept for running it again; the check keeps all three.
    const named = ok(await trials.test({ test: made.test, cases: [rootOnly!.id], n: 1 }));
    assert.deepEqual(named.cases.map((c) => c.id), [rootOnly!.id]);
    await settled(strut, "Tone");
    const again = ok(await trials.test({ test: made.test, n: 1 }));
    assert.deepEqual(again.cases.map((c) => c.id), [rootOnly!.id], "running it again runs the named ones");
    await settled(strut, "Tone");
    assert.equal((await trials.checks("Tone"))!.checks.find((c) => c.id === polite.id)!.cases.length, 3);
    assert.match((await trials.test({ test: made.test, cases: ["nope"], n: 1 }) as { error: string }).error, /is not one of this test's checks' cases/);

    // None read it: said, not run.
    ok(await trials.setCases({ claim: polite.id, cases: [{ workflow: "job", input: { prompt: "Say good night." }, pages: ["Tone"] }] }));
    assert.match((await trials.test({ root: "Tone", changes: [{ concept: "Brevity", docs: "Two words." }], n: 1 }) as { error: string }).error, /none of the 1 cases these checks hold read "Brevity"/);
    // Its description is what the page above it shows of it: a change to that reaches those who read the page above.
    const described = ok(await trials.test({ root: "Tone", changes: [{ concept: "Brevity", docs: "Keep it short.", description: "how short replies are" }], n: 1 }));
    assert.equal(described.cases.length, 1, "the one that read the page above it runs");
    await settled(strut, "Tone");
  });

  it("a trial a job asked for spends that job's budget: each sample's cost and its judging are on the job's ledger after the samples' own jobs are gone, and a spent budget runs no more", async () => {
    // A step that spent on model calls, as an agent does.
    const spend = defineStep({
      type: "trialtest/spend",
      input: z.object({}),
      output: z.any(),
      async run() {
        return withUsage({}, { modelCalls: 1, usage: { ...emptyUsage(), inputTokens: 1, outputTokens: 1 }, cost: 2 });
      },
    });
    const strut = await boot([spend] as AnyStepDef[]);
    const trials = trialsOf(strut);
    const jobs = (strut.services as unknown as { jobs: JobsCapability }).jobs;
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } }]);
    await strut.workspace.publishWorkflowByContent(
      "job",
      ["name: job", "steps:", "  - id: page", "    type: context/concept", "    config: { name: Tone, frame: false }", "  - id: spend", "    type: trialtest/spend", "  - id: result", "    type: pack", '    config: { text: "{{ page.text }}" }', ""].join("\n"),
    );
    const added = ok(await trials.addCheck({ concept: "Tone", text: POLITE }, asAdmin("ada")));
    ok(await trials.setCases({ claim: added.id, cases: [{ workflow: "job", input: { prompt: "Set it up." } }] }));
    await jobs.setBudget!("experiment", 100);

    ok(await trials.trial({ claim: added.id, n: 2, budgetJob: "experiment" }));
    const view = await settled(strut, "Tone");
    const samples = of(view, added.id).samples;
    assert.equal(samples.length, 2, JSON.stringify(view.problem));
    const spent = (await readJobRecord(jobRoot(dir, "experiment")))!.spent ?? {};
    for (const s of samples) {
      const start = (await store.getRunEvents("job", s.run)).find((e) => e.type === "run.start")!;
      assert.match(start.job ?? "", /^trial-/, "each sample is still a job of its own");
      assert.equal(start.budgetJob, "experiment");
      assert.equal(spent[s.run], 2, "its cost is on the experiment's ledger");
    }
    const judging = Object.keys(spent).filter((r) => !samples.some((s) => s.run === r));
    assert.ok(judging.length >= 1 && judging.every((r) => spent[r]! > 0), `the judge's calls spend it too: ${JSON.stringify(spent)}`);

    // Down to its last tenth: that is the job's own, to report with, so the
    // next trial starts nothing and the page says why.
    const used = Object.values(spent).reduce((n, c) => n + c, 0);
    await jobs.setBudget!("experiment", used / 0.95);
    ok(await trials.trial({ claim: added.id, n: 1, budgetJob: "experiment" }));
    const kept = await settled(strut, "Tone");
    assert.match(kept.problem ?? "", /job_budget_kept: job "experiment" has \$[\d.]+ of its \$[\d.]+ budget left, kept for the job to say what its runs showed/);
    assert.equal(of(kept, added.id).samples.length, 2, "nothing more was judged");

    // Spent: the next trial's samples are refused, and the page says why.
    await jobs.setBudget!("experiment", 1);
    ok(await trials.trial({ claim: added.id, n: 1, budgetJob: "experiment" }));
    const after = await settled(strut, "Tone");
    assert.match(after.problem ?? "", /job_budget_spent: job "experiment"/);
    assert.equal(of(after, added.id).samples.length, 2, "nothing more was judged");
  });

  /** A claim on the workflow `slow`, whose runs wait in `trialtest/wait` until `letGo`, and a job's
   *  workflow, whose turn starts a trial of it when told to. A minute is not waited for: a strut
   *  booted again looks at once (src/follow-ups.ts). */
  const tuning = async () => {
    const waiting: Array<() => void> = [];
    const wait = defineStep({ type: "trialtest/wait", input: z.object({}), output: z.any(), run: () => new Promise((go) => waiting.push(() => go({}))) });
    const spend = defineStep({
      type: "trialtest/spend",
      input: z.object({}),
      output: z.any(),
      run: async () => withUsage({}, { modelCalls: 1, usage: { ...emptyUsage(), inputTokens: 1, outputTokens: 1 }, cost: 2 }),
    });
    const good = defineStep({ type: "trialtest/good", input: z.object({}), output: z.any(), run: async () => ({ supports: true, content: "it went" }) });
    const go = defineStep({
      type: "trialtest/go",
      input: z.object({ prompt: z.string() }),
      output: z.any(),
      async run({ prompt }, ctx: StepContext) {
        const input = prompt.startsWith("{") ? JSON.parse(prompt) : null;
        return input ? ctx.registry![input.concept ? "knowledge/test" : "knowledge/trial"]!.run(input, ctx as never) : {};
      },
    });
    const steps = [wait, spend, good, go] as AnyStepDef[];
    const strut = await boot(steps);
    await strut.workspace.publishWorkflowByContent("slow", ["name: slow", "steps:", "  - id: wait", "    type: trialtest/wait", "  - id: spend", "    type: trialtest/spend", ""].join("\n"));
    await strut.workspace.publishWorkflowByContent(
      "job",
      ["name: job", "input:", "  prompt: { type: string }", "steps:", "  - id: go", "    type: trialtest/go", '    config: { prompt: "{{ input.prompt }}" }', "  - id: result", "    type: pack", '    config: { text: "{{ input.prompt }}", started: "{{ go }}" }', ""].join("\n"),
    );
    const { buildClaimsAuthoring } = await import("../claims-authoring.js");
    const claims = buildClaimsAuthoring({ graph: backend, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
    const claim = ok(await claims.addClaim({ subjects: [{ kind: "workflow", name: "slow" }], text: "It goes", checks: [{ type: "trialtest/good", config: {}, policy: "manual" }] }, { publisher: "ada", scoped: false })).id;
    ok(await trialsOf(strut).setCases({ claim, cases: [{ workflow: "slow", input: {} }] }));
    const until = async <T>(read: () => Promise<T | undefined> | T | undefined, what: string): Promise<T> => {
      // A fresh strut's start is in some of these waits.
      for (const end = Date.now() + 60_000; Date.now() < end; ) {
        const v = await read();
        if (v !== undefined) return v;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`${what} never happened`);
    };
    const record = async (job: string) => (await readJobRecord(jobRoot(dir, job)))!;
    /** The job's turn, run as its person would start it: what its first step was answered. */
    const start = async (job: string, n: number, what: object = { claim }) => {
      await (strut.services as unknown as { jobs: JobsCapability }).jobs.setBudget!(job, 40);
      const { runId } = await strut.run("job", { prompt: JSON.stringify({ ...what, n }) }, { job, actor: "bob" });
      const { started } = (await store.getRunSummary("job", runId))!.output as { started: { batch: { id: string }; followUp: boolean } };
      assert.equal(started.followUp, true, JSON.stringify(started));
      return started.batch.id;
    };
    const held = (n: number) => until(() => (waiting.length >= n ? true : undefined), `${n} runs under way`);
    const letGo = () => waiting.splice(0).forEach((f) => f());
    const ended = (on: Strut, id: string) => until(async () => ((v) => (v && v.status !== "running" ? v : undefined))(await trialsOf(on).record(id)), "the trial's end");
    return { strut, steps, claim, until, record, start, held, letGo, waiting, ended };
  };

  it("a job whose trial spends its budget out still gets its turn, once, with what it showed", async () => {
    const { strut, steps, until, record, start, letGo, waiting, ended } = await tuning();
    const id = await start("tuner", 40);
    const pump = setInterval(letGo, 10);
    const v = await ended(strut, id).finally(() => clearInterval(pump));
    assert.equal(waiting.length, 0);
    const { done, judged, unrun } = v.arms[0]!;
    assert.ok(done > 4 && done < 20 && judged === done && unrun === 40 - done, JSON.stringify(v.arms[0]));
    await strut.close();
    struts.splice(struts.indexOf(strut), 1);
    const { jobs } = (await boot(steps)).services as unknown as { jobs: JobsCapability };
    const after = await until(async () => ((r) => (r.runs?.length === 2 && !r.followUps ? r : undefined))(await record("tuner")), "the job's turn");
    const turn = after.runs![1]!.runId;
    const said = await until(async () => (await store.getRunSummary("job", turn))?.output as { text: string } | undefined, "the turn's end");
    assert.match(said.text, /^knowledge\/trials .* settled\. Its answer:/);
    assert.ok(said.text.includes(`"passed":${done},"judged":${done}`), said.text);
    assert.match(said.text, /job_budget_kept: job \\"tuner\\" has \$[\d.]+ of its \$40 budget left/);
    const left = (await jobs.budget!("tuner"))!;
    assert.ok(left.leftUsd > 0, `it still has something to report with: ${JSON.stringify(left)}`);
  });

  it("a person stops a trial at its door: the run under way is cancelled as any run is; a page's test stops by its batch", async () => {
    const { strut, claim, held, letGo, ended } = await tuning();
    const post = (path: string, body: unknown = {}) => strut.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const { trial } = (await (await post("/trials", { claim, n: 2 })).json()) as { trial: { id: string } };
    await held(2);
    const res = await post(`/trials/${trial.id}/stop`);
    assert.deepEqual([res.status, await res.json()], [202, { ok: true }]);
    letGo();
    const v = await ended(strut, trial.id);
    assert.deepEqual([v.status, v.stopped, v.arms[0]!.lost, v.arms[0]!.judged], ["stopped", "a person stopped it", 2, 0]);
    const statuses = async () => Promise.all((await store.listRuns("slow")).map(async (r) => (await store.getRunSummary("slow", r))?.status));
    assert.deepEqual(await statuses(), ["cancelled", "cancelled"]);
    assert.equal((await post(`/trials/${trial.id}/stop`)).status, 409, "it has ended");
    assert.equal((await post("/trials/tnope/stop")).status, 404);

    // A page's test: the same stop, and its page says why it has no verdicts.
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } }]);
    const rule = ok(await trialsOf(strut).addCheck({ concept: "Tone", text: POLITE }, asAdmin("ada")));
    ok(await trialsOf(strut).setCases({ claim: rule.id, cases: [{ workflow: "slow", input: {} }] }));
    const test = ok(await trialsOf(strut).test({ concept: "Tone", docs: "Be curt.", n: 1 }));
    await held(2);
    assert.equal((await post(`/trials/${test.batch.id}/stop`)).status, 202);
    letGo();
    assert.match((await settled(strut, "Tone")).problem ?? "", /2 of 2 samples have no verdict: a person stopped it/);
    assert.deepEqual(await statuses(), Array(4).fill("cancelled"));
  });

  it("a fresh case stopped: its run is cancelled in the strut it runs in, and kept here as lost", async () => {
    const { strut, claim, held, letGo, ended } = await tuning();
    ok(await trialsOf(strut).setCases({ claim, cases: [{ workflow: "slow", input: {}, start: { packages: [] } }] }));
    const { batch } = ok(await trialsOf(strut).trial({ claim, n: 1, by: "ada" }));
    await held(1);
    ok(await trialsOf(strut).stop({ id: batch.id, why: "a person stopped it" }));
    letGo();
    const v = await ended(strut, batch.id);
    assert.deepEqual([v.status, v.arms[0]!.lost, v.arms[0]!.judged, v.left[0]!.why], ["stopped", 1, 0, "the run was cancelled"]);
    const [run] = await store.listRuns("slow");
    assert.equal((await store.getRunSummary("slow", run!))?.status, "cancelled");
  });

  it("a job cancelled stops the trial it started, though no run of the job is in flight: its person's call, and nobody else's", async () => {
    const { strut, record, start, held, letGo, ended } = await tuning();
    const id = await start("tuner", 6);
    await held(4);
    const cancel = (actor: string, job = "tuner") => strut.run(flow("stop", { input: z.any(), steps: [step("s", "job/cancel", { job })] }), {}, { actor });
    assert.match((await cancel("eve")).error?.message ?? "", /started by someone else/);
    assert.equal((await trialsOf(strut).record(id))!.status, "running");
    const r = await cancel("bob");
    assert.equal(r.status, "success", r.error?.message);
    assert.equal((r.output as { state: string }).state, "cancelled");
    letGo();
    const v = await ended(strut, id);
    assert.deepEqual([v.status, v.stopped, v.arms[0]!.lost, v.arms[0]!.unrun], ["stopped", "its job was cancelled", 4, 2]);
    assert.match((await cancel("bob")).error?.message ?? "", /./, "nothing is left to stop");
    // One whose trial just ended, and which is still to be told: the turn is what is left to stop.
    const early = await start("early", 1);
    await held(1);
    letGo();
    assert.equal((await ended(strut, early)).status, "done");
    assert.equal((await record("early")).followUps?.length, 1);
    assert.equal((await cancel("bob", "early")).status, "success");
    assert.equal((await record("early")).followUps, undefined);
  });

  it("a job cancelled gets no turn when what it started stops, a trial or a page's test, after a restart too; what another step follows up stays", async () => {
    const { strut, steps, until, record, start, held, letGo, ended } = await tuning();
    await backend.nodes.writeMany([{ type: "Concept", data: { name: "Tone", description: "how replies sound", docs: "Be polite." } }]);
    const rule = ok(await trialsOf(strut).addCheck({ concept: "Tone", text: POLITE }, asAdmin("ada")));
    ok(await trialsOf(strut).setCases({ claim: rule.id, cases: [{ workflow: "slow", input: {} }] }));
    const id = await start("tuner", 2);
    await start("tuner", 1, { concept: "Tone", docs: "Be curt." });
    await held(4);
    const before = (await record("tuner")).runs!;
    // Another step's: a build that is not done yet.
    let looks = 0;
    const bake = defineStep({ type: "trialtest/bake", input: z.object({}), output: z.any(), run: async () => ({ settled: false, looks: ++looks }) }) as AnyStepDef;
    await (strut.services as unknown as { jobs: JobsCapability }).jobs.followUp!({ job: "tuner", runId: before[0]!.runId, id: "bake", look: { type: "trialtest/bake", input: {} } });
    assert.equal((await record("tuner")).followUps!.length, 3);

    const r = await strut.run(flow("stop", { input: z.any(), steps: [step("s", "job/cancel", { job: "tuner" })] }), {}, { actor: "bob" });
    assert.equal(r.status, "success", r.error?.message);
    letGo();
    assert.equal((await ended(strut, id)).status, "stopped");
    await settled(strut, "Tone");
    await strut.close();
    struts.splice(struts.indexOf(strut), 1);
    // A strut started again looks at once at all that is pending.
    await boot([...steps, bake]);
    await until(() => looks || undefined, "the look at the build");
    await new Promise((r) => setTimeout(r, 500));
    const after = await record("tuner");
    assert.deepEqual([after.runs!.map((x) => x.runId), after.followUps?.map((f) => f.id)], [before.map((x) => x.runId), ["bake"]]);
  });

  it("a job deleted while its trial runs: the trial stops, and what it had under way does not bring the job back", async () => {
    const { strut, start, held, letGo, waiting, ended } = await tuning();
    const id = await start("tuner", 12);
    await held(4);
    const res = await strut.app.request("/jobs/tuner", { method: "DELETE" });
    assert.equal(res.status, 200, await res.clone().text());
    const pump = setInterval(letGo, 10);
    const v = await ended(strut, id).finally(() => clearInterval(pump));
    assert.equal(waiting.length, 0);
    assert.deepEqual([v.status, v.stopped, v.arms[0]!.lost, v.arms[0]!.unrun], ["stopped", "its job was deleted", 4, 8], JSON.stringify(v.arms[0]));
    assert.equal(await readJobRecord(jobRoot(dir, "tuner")), null);
  });
});

describe("what a batch left with no verdict, in a line", () => {
  it("names the runs that never opened the page apart from the rest", () => {
    assert.equal(unjudgedLine({ total: 8, missing: 6, unopened: 6 }), "6 of 8 samples have no verdict: their runs never opened the concept");
    assert.equal(unjudgedLine({ total: 8, missing: 6, unopened: 0 }), "6 of 8 samples have no verdict: the judge gave none");
    assert.equal(unjudgedLine({ total: 8, missing: 6, unopened: 0, why: "boom" }), "6 of 8 samples have no verdict: boom");
    assert.equal(unjudgedLine({ total: 8, missing: 6, unopened: 4 }), "6 of 8 samples have no verdict: 4 of them never opened the concept; the judge gave none for 2");
    assert.equal(unjudgedLine({ total: 8, missing: 6, unopened: 4, why: "boom" }), "6 of 8 samples have no verdict: 4 of them never opened the concept; 2 more: boom");
    assert.equal(unjudgedLine({ total: 1, missing: 1, unopened: 0, why: "x".repeat(400) }), `1 of 1 samples have no verdict: ${"x".repeat(300)}…`);
    // A claim on a workflow: the runs that never ran it.
    assert.equal(unjudgedLine({ total: 6, missing: 2, unopened: 2, touched: 'the workflow "shout"' }), '2 of 6 samples have no verdict: their runs never ran the workflow "shout"');
  });
});

describe("the conversation a case's person reads", () => {
  it("what was asked, each reply (a job's text and its question, else the output; a failed turn's error) and what they answered", () => {
    assert.equal(
      personThread({ prompt: "  Add a Forwards tab.  ", kind: "Workflow Builder" }, [
        { reply: { text: "Added it.", artifacts: [], ask: { message: "Show fees too?" } }, said: "No." },
        { reply: { text: "Left fees out." } },
      ]),
      "YOU ASKED:\nAdd a Forwards tab.\n\nTHE REPLY:\nAdded it.\n\nIt asks you: Show fees too?\n\nYOU ANSWERED:\nNo.\n\nTHE REPLY:\nLeft fees out.",
    );
    assert.equal(personThread({ word: "hi" }, [{ reply: { greeting: "hello" } }]), 'YOU ASKED:\n{"word":"hi"}\n\nTHE REPLY:\n{"greeting":"hello"}');
    assert.equal(personThread({ prompt: "Go" }, [{ reply: undefined, error: "budget spent" }]), "YOU ASKED:\nGo\n\nTHE REPLY:\nThe turn failed: budget spent");
  });
});

describe("which claims cases test", () => {
  it("what a run does: a claim on a Concept, a workflow or a step, never on an app, a node or a job", () => {
    assert.equal(caseRefusal("c1", [{ kind: "concept", name: "Tone" }]), null);
    assert.equal(caseRefusal("c1", [{ kind: "workflow", name: "builder" }, { kind: "step", type: "clip/compute-times" }]), null);
    assert.equal(caseRefusal("c1", []), 'no claim "c1"');
    assert.equal(
      caseRefusal("c1", [{ kind: "app", name: "acme/board" }]),
      'claim "c1" is about the app "acme/board": cases test a claim on what a run does (a Concept, a workflow, a step); an app\'s claims are checked on the app itself',
    );
    assert.match(caseRefusal("c1", [{ kind: "workflow", name: "builder" }, { kind: "job", id: "j1" }]) ?? "", /about the job "j1"/);
    assert.match(caseRefusal("c1", [{ kind: "node", name: "Workspace/acme" }]) ?? "", /about the node "Workspace\/acme"/);
  });
});
