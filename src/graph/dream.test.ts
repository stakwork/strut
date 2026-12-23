/**
 * The dream end to end: a whole strut on a graph workspace, the shipped
 * `dream` and `concept-check` workflows, and a stand-in model that plays
 * each agent by its system prompt. A person corrects the assistant; the
 * dream reads the turns, writes a claim on the page with the standard
 * check, records what the person said against it, and CHANGES the tree:
 * at once by default, the history's commit carrying its run; as a
 * proposal a person accepts first where the tree is reviewed (`review`).
 * Either way the page's version moves, the claim reads stale, and the next
 * turn that opens the page is judged by `concept-check`. What a cycle
 * learned is read back afterwards (`knowledge/cycles`). A dream with
 * nothing new calls no model. It learns from what happened too: what
 * `dream/changes` hands over is dream-changes.test.ts's.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import yaml from "js-yaml";
import { z } from "zod";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphBackend } from "./backend.js";
import { projectionsSettled } from "./projector.js";
import { parseGraphReaders } from "./scope.js";
import { setNodeProps, testBackends } from "./test-util.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { PERSONAL_CONCEPTS, STRUT_CONCEPTS } from "../concept-seed.js";
import { createStrut, type Strut } from "../createStrut.js";
import { CONCEPT_CHECK_WORKFLOW, KNOWLEDGE_CLAIMS_PER_RUN, type KnowledgeCapability } from "../knowledge.js";
import { ORCHESTRATOR_WORKFLOW } from "../orchestrator-seed.js";
import { isSealedStep, sealedStepPatterns } from "../sealed.js";
import { MemoryRunStore } from "../store.js";
import { runWorkflow } from "../runner.js";
import { createRegistry } from "../steps/registry.js";
import type { Flow } from "../core.js";
import addClaimStep from "../steps/lib/knowledge/add-claim.js";
import addEvidenceStep from "../steps/lib/knowledge/add-evidence.js";
import pageStep from "../steps/lib/knowledge/page.js";
import claimsStep from "../steps/lib/knowledge/claims.js";
import cyclesStep from "../steps/lib/knowledge/cycles.js";
import doneStep from "../steps/lib/dream/done.js";
import turnsStep from "../steps/lib/dream/turns.js";
import historyRead from "../steps/lib/history/read.js";
import { RUN_STEP_FLOW } from "../run-step.js";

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

const CLAIM = "Summaries are three lines or fewer";
const SAID = "too long, keep summaries to three lines";
const NEW_DOCS = "Summaries are three lines or fewer.";

/** A person's own strut (Peel): who reads which namespace. The dream is strut's own job, a `jobs` reader. */
const PEEL_READERS = parseGraphReaders({
  assistant: { workflows: ["orchestrator"], namespaces: ["private", "shared"] },
  jobs: { namespaces: ["private", "shared"], exclude_domains: ["Strut"] },
  apps: { namespaces: ["shared"], exclude_domains: ["Strut"] },
  peers: { namespaces: ["shared"], exclude_domains: ["Strut"] },
  builder: { namespaces: ["*"] },
  ui: { namespaces: ["*"] },
});

// Every engine, and a Ladybug file again under a personal strut's reader lists.
const VARIANTS = testBackends().flatMap((tb) => [{ tb, readers: undefined }, ...(tb.kind === "ladybug" ? [{ tb, readers: PEEL_READERS }] : [])]);

for (const { tb, readers } of VARIANTS) describe(`the dream on ${tb.name}${readers ? ", under a personal strut's reader lists" : ""}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let dir = "";
  let provider: http.Server;
  let strut: Strut | undefined;
  /** Which agent each model call was for, in order. */
  let calls: string[] = [];
  /** What the dream's agent was first sent (its system prompt, and its messages), and what each judge was sent. */
  let tendSystem = "";
  let tendPrompt = "";
  /** The tools the dream's agent was offered, as the model sees them. */
  let tendTools = "";
  let judged: string[] = [];
  /** What the stand-in judge answers: a verdict, or none (the rule is not about that run). */
  let verdict: boolean | null = false;
  /** What the stand-in tender does: the usual script, or nothing to learn. */
  let lesson = true;
  /** The model refuses the dream's agent: the run fails before it answers. */
  let broken = false;
  /** A page of its own guidance the stand-in tender opens first, by name. */
  let openFirst = "";
  /** The pages the tender deletes, by ref_id, one a turn. */
  let drops: string[] = [];
  /** A page from git the stand-in tender changes in place of adding one (its ref_id), and what it was last sent. */
  let editSeeded = "";
  /** The first line of that page's docs, which the dream's edit quotes. */
  let editSeededLine = "";
  let tendLast = "";
  /** A record the stand-in tender's new page is about, and a page it links to that record with no other change (ref_ids). */
  let about = "";
  let linkOnly = "";
  const ENV = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "STRUT_API_KEY", "AI_SDK_LOG_WARNINGS", "GOOGLE_API_KEY", "TYPESAFE_AI_API_KEY"];
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

  before(async () => {
    let n = 0;
    provider = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const body = JSON.parse(raw) as { system?: unknown; tools?: unknown; messages: Array<{ role: string; content: unknown }> };
        const system = JSON.stringify(body.system ?? "");
        const all = JSON.stringify(body.messages);
        const say = (name: string, input: unknown) => res.end(toolUse(`toolu_${++n}`, name, input));
        if (broken && system.includes("You are the dream.")) {
          calls.push("tend");
          res.writeHead(400, { "content-type": "application/json" });
          return res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no" } }));
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (system.includes("You are the dream.")) {
          calls.push("tend");
          const turn = body.messages.filter((m) => m.role === "assistant").length;
          if (turn === 0) [tendSystem, tendPrompt, tendTools] = [system, all, JSON.stringify(body.tools ?? [])];
          tendLast = all;
          if (openFirst && turn === 0) return say("graph_graph_get", { node_type: "Concept", name: openFirst, children: "PARENT_OF" });
          if (drops[turn]) return say("knowledge_delete_page", { ref_id: drops[turn], reason: "It holds no more." });
          if (!lesson) return say("final_answer", { lessons: [] });
          // The run whose work was corrected (turn 0's), the root's ref_id, and the claim once it is written.
          const run = /turn 0 · [^\]]*? · run orchestrator (\d+)/.exec(all)?.[1];
          const root = /CONCEPT \\+"Personal\\+" \(ref_id ([0-9a-f-]+)\)/.exec(all)?.[1];
          const claim = /\\+"id\\+":\\+"([0-9a-z]{32})\\+"/.exec(all)?.[1];
          if (turn === 0) return say("knowledge_add_claim", { concept: "Personal", text: CLAIM });
          if (turn === 1) return say("knowledge_add_evidence", { claim, workflow: "orchestrator", run, said: SAID, by: "evan" });
          // A page whose text comes from git: the tool answers for it.
          if (turn === 2 && editSeeded) return say("knowledge_edit_page", { ref_id: editSeeded, edits: [{ old: editSeededLine, new: `${NEW_DOCS}\n${editSeededLine}` }], rationale: "Summaries run long." });
          // The root is never edited: the lesson goes on a page under it.
          if (turn === 2)
            return say("knowledge_add_page", {
              source_ref_id: root,
              edge_type: "PARENT_OF",
              target_type: "Concept",
              target_data: { name: "Summaries", description: "How long a summary may be: open it before writing one.", docs: NEW_DOCS },
              rationale: "The person said summaries run long; no page says how long they may be.",
              ...(about ? { about: [about] } : {}),
            });
          if (turn === 3 && linkOnly) return say("knowledge_edit_page", { ref_id: linkOnly, about: [about], rationale: "It is about the same job." });
          return say("final_answer", { lessons: [{ session: "c-1", turn: 1, said: SAID, concept: "Personal", claim: CLAIM, claim_id: claim, recorded: true, change: "a Summaries page under Personal" }] });
        }
        if (system.includes("You judge whether a piece of work did what a rule says")) {
          calls.push("judge");
          judged.push(all);
          return say("final_answer", verdict === null ? { content: "this run wrote no summary" } : { supports: verdict, content: verdict ? "three lines" : "eight lines" });
        }
        calls.push("assistant");
        say("final_answer", { text: "Hello.", artifacts: [] });
      });
    });
    await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
    process.env["ANTHROPIC_API_KEY"] = "test-key";
    process.env["AI_SDK_LOG_WARNINGS"] = "false";
    for (const k of ["STRUT_API_KEY", "GOOGLE_API_KEY", "TYPESAFE_AI_API_KEY"]) delete process.env[k]; // no decision model: a turn's memory is the root alone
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
    calls = [];
    judged = [];
    tendSystem = "";
    tendPrompt = "";
    tendTools = "";
    verdict = false;
    lesson = true;
    broken = false;
    openFirst = "";
    drops = [];
    editSeeded = "";
    tendLast = "";
    about = "";
    linkOnly = "";
    dir = join(tmpdir(), `strut-dream-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    strut = await createStrut({
      workspace: new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") }),
      store: new MemoryRunStore(),
      dataDir: dir,
      serveUi: false, enableChat: false, scheduler: false, stt: false, autoResume: false,
      job: false, builder: false, orchestrator: {}, concepts: { personal: true, claims: false },
      ...(readers ? { graphReaders: readers } : {}),
    });
    await strut.secretStore.set("STRUT_DEFAULT_MODEL", "anthropic/claude-sonnet-4-5");
  });
  afterEach(async () => {
    await projectionsSettled(backend);
    await strut?.close();
    strut = undefined;
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  const json = async <T = Record<string, any>>(path: string, init?: RequestInit): Promise<T> => {
    const res = await strut!.app.request(path, init);
    assert.ok(res.status < 300, `${path}: ${res.status} ${await res.clone().text()}`);
    return (await res.json()) as T;
  };
  const post = (path: string, body: unknown = {}) => json(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  /** Runs `workflow` to its end: its summary. */
  async function runOf(workflow: string, body: unknown = {}): Promise<Record<string, any>> {
    const { runId } = await post(`/workflows/${workflow}/run`, body);
    for (let i = 0; i < 3000; i++) {
      // 404 until the run's first event is on file.
      const s = (await (await strut!.app.request(`/workflows/${workflow}/runs/${runId}`)).json()) as Record<string, any>;
      if (s["status"] && s["status"] !== "running" && !s["partial"]) return s;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`${workflow} never finished`);
  }
  const say = async (text: string, session = "c-1") => {
    const run = await runOf(ORCHESTRATOR_WORKFLOW, { input: { prompt: text, session } });
    assert.equal(run["status"], "success", JSON.stringify(run).slice(0, 800));
    return run;
  };
  const dream = async (input: Record<string, unknown> = {}) => {
    calls = [];
    const run = await runOf("dream", { input });
    assert.equal(run["status"], "success", JSON.stringify(run).slice(0, 1500));
    return run;
  };
  /** The verify pass over one run, joined or repeated: what it did. */
  const verified = (workflow: string, runId: string) => post(`/workflows/${workflow}/runs/${runId}/verify`);
  const claimsOn = async (name: string) => (await json<{ claims: Array<Record<string, any>> }>(`/claims?kind=concept&name=${encodeURIComponent(name)}`)).claims;
  const docsOf = async (name: string) => (await (strut!.services as unknown as { knowledge: KnowledgeCapability }).knowledge.page(name))?.docs;

  /** The history's commits carrying `run` that changed a Concept page; null where this strut keeps no history (no `git`). */
  const commitsOf = async (run: string) => {
    const r = (await historyRead.run(historyRead.input.parse({ action: "log", run, path: "concepts" }), { services: strut!.services } as never)) as {
      history?: false;
      commits?: Array<{ subject: string; runs: string[]; changes: Array<{ path: string; status: string }> }>;
    };
    return r.history === false ? null : r.commits!;
  };
  /** What the dream learned, cycle by cycle (the Knowledge door's `cycles`). */
  const cycles = async (opts: { tree?: string } = {}) =>
    (await (strut!.services as unknown as { knowledge: KnowledgeCapability }).knowledge.cycles(opts)) as unknown as Array<Record<string, any>>;
  /** The page strut ships, shown to an admin: what knowledge/cycles answers, and no one else. */
  const ADMIN_PAGE = { workflow: RUN_STEP_FLOW, app: { name: "strut/knowledge", version: "v1", firstParty: true, admin: true } };
  const cyclesAs = async (ctx: Record<string, unknown>) =>
    ((await cyclesStep.run(cyclesStep.input.parse({}), { services: strut!.services, ...ctx } as never)) as { cycles: Array<Record<string, any>> }).cycles;

  it("a correction becomes a claim with the standard check, the person's word against it, and a CHANGE made at once: no proposal, the history's commit carries the run, and the next turn is judged", async () => {
    const first = await say("summarise my notes from Monday");
    await say(SAID);
    const docsBefore = await docsOf("Personal");

    const run = await dream();
    assert.deepEqual(calls, ["tend", "tend", "tend", "tend"]);
    // Its rules come from pages, not from the workflow: the mechanics, then the `Dream` page (what holds for any
    // source, with the sources under it), then the page of the source it reads.
    const at = (s: string) => tendSystem.indexOf(s);
    for (const s of ["You are the dream.", 'the \\"Dream\\" Concept', "## Where a lesson goes", "- Assistant Conversations — ", 'the \\"Assistant Conversations\\" Concept', "Look for the moments a person corrected the assistant"]) assert.ok(at(s) >= 0, s);
    assert.ok(at("You are the dream.") < at('the \\"Dream\\" Concept') && at("## Where a lesson goes") < at('the \\"Assistant Conversations\\" Concept'), "mechanics, the root, then the source");
    // Not reviewed: the tools that change the tree run, and none says it waits for a person.
    for (const t of ["knowledge_add_page", "knowledge_edit_page", "knowledge_delete_page"]) assert.ok(tendTools.includes(t), t);
    assert.ok(!tendTools.includes("graph_delete_node"), "and it deletes nothing else");
    assert.ok(!tendTools.includes("PROPOSED") && !tendSystem.includes("nothing changes until"), "nothing waits");
    // The transcript the agent was handed: each turn with its run and the pages that run opened, then the root as a tender reads it.
    assert.match(tendPrompt, new RegExp(`\\[session c-1 · turn 0 · [^\\]]* · run orchestrator ${first["runId"]}[^\\]]*\\]\\\\+nOPENED: [^\\\\]*Personal`));
    assert.match(tendPrompt, /PERSON: too long, keep summaries to three lines/);
    assert.match(tendPrompt, /CONCEPT \\+"Personal\\+" \(ref_id [0-9a-f-]+\) — a root/);
    const out = run["output"] as Record<string, any>;
    assert.deepEqual([out["root"], out["review"], out["turns"], out["more"], out["stuck"]], ["Personal", false, 2, false, []]);
    assert.deepEqual(out["lessons"].map((l: any) => [l.session, l.turn, l.concept, l.claim, l.recorded, l.change]), [["c-1", 1, "Personal", CLAIM, true, "a Summaries page under Personal"]]);
    assert.deepEqual(JSON.parse(await readFile(join(dir, "dream", "personal.json"), "utf-8")).marks, { "c-1": 1 });

    // The claim: written at once, by the AI, with the one check a tender's claims get.
    let [claim] = await claimsOn("Personal");
    assert.deepEqual([claim!["text"], claim!["speaker"]], [CLAIM, "ai"]);
    assert.deepEqual(
      claim!["checks"].map((k: any) => [k.name, k.type, k.config.workflow, k.config.input.claim, k.policy, k.publisher]),
      [["judge", "subflow", CONCEPT_CHECK_WORKFLOW, CLAIM, "on_change", "ai"]],
    );
    // What the person said is their word against it, about the page as turn 0's run read it. The change then
    // landed, and the root's version covers the pages listed under it: the claim reads stale, waiting for a judge.
    assert.deepEqual([claim!["status"], claim!["unverified"]], ["stale", 1]);
    assert.deepEqual([claim!["latest"].content, claim!["latest"].by, claim!["latest"].run.runId, claim!["latest"].mode], [SAID, "evan", first["runId"], "asserted"]);

    // The change is made, not proposed: a page under the root, the root's own text as it was.
    assert.deepEqual((await json<{ proposals: unknown[] }>(`/proposals?runId=${run["runId"]}`)).proposals, []);
    assert.equal(await docsOf("Personal"), docsBefore);
    assert.equal(await docsOf("Summaries"), NEW_DOCS);

    // What it changed is the history's: the commit carries the dream's run (`Run:`).
    const commits = await commitsOf(run["runId"]);
    assert.equal(commits === null, !strut!.history, "read wherever this strut keeps a history");
    if (commits) {
      assert.ok(commits.length >= 1 && commits.every((c) => c.runs.includes(run["runId"])), JSON.stringify(commits));
      assert.ok(commits.some((c) => c.changes.some((ch) => ch.path === "concepts/concept-summaries.md" && ch.status === "added")), JSON.stringify(commits));
    }

    // And what it learned, read back as strut's own page shows an admin: the cycle, with its lessons.
    const [cycle] = await cycles();
    assert.deepEqual([cycle!["run"], cycle!["status"], cycle!["tree"], cycle!["source"], cycle!["review"], cycle!["turns"]], [run["runId"], "success", "Personal", "Assistant Conversations", false, 2]);
    assert.deepEqual(cycle!["lessons"], [{ session: "c-1", turn: 1, said: SAID, concept: "Personal", claim: CLAIM, claim_id: claim!["id"], recorded: true, change: "a Summaries page under Personal" }]);

    // Nothing new to read: no model is called, nothing is written twice, and it is no cycle.
    const quiet = await dream();
    assert.deepEqual(calls, []);
    assert.deepEqual([quiet["output"]["turns"], quiet["output"]["lessons"]], [0, []]);
    assert.equal((await claimsOn("Personal")).length, 1);
    assert.deepEqual((await cycles()).map((c) => c["run"]), [run["runId"]]);
    assert.deepEqual(await cycles({ tree: "Job" }), []);

    // The dream's own run opened its own pages, never the tree it tends (a tender reads through knowledge/page):
    // it is not checked against the claim on Personal. A quiet dream opened nothing.
    const knowledge = (strut!.services as unknown as { knowledge: KnowledgeCapability }).knowledge;
    assert.deepEqual((await knowledge.opened("dream", run["runId"]))?.sort(), ["Assistant Conversations", "Dream"]);
    assert.deepEqual(await knowledge.opened("dream", quiet["runId"]), []);
    assert.deepEqual((await verified("dream", run["runId"]))["checks"], []);

    // The root is in the turn's prompt, not the system prompt a conversation keeps from its first turn
    // (context/memory): the page the dream added is new under it, so the conversation the correction was
    // made in is sent it on its next turn, and the judge is handed that run.
    verdict = true;
    calls = [];
    const next = await say("summarise Tuesday's notes");
    assert.equal(next["output"]["session"]["keptSystem"], undefined, "the system prompt did not move");
    const sent = (await json<Array<Record<string, any>>>(`/workflows/${ORCHESTRATOR_WORKFLOW}/runs/${next["runId"]}/events`)).find((e) => e["type"] === "step.end" && e["stepType"] === "context/memory")!["output"] as { text: string };
    assert.match(sent.text, /- Summaries — How long a summary may be/);
    const pass = await verified(ORCHESTRATOR_WORKFLOW, next["runId"]);
    assert.deepEqual(pass["checks"].map((k: any) => [k.path, k.lastVerify]), [["concept:Personal", { ran: true }]]);
    assert.equal(judged.length, 1);
    assert.match(judged[0]!, new RegExp(`THE RULE: ${CLAIM}`));
    assert.match(judged[0]!, /WHAT IT WAS ASKED:[^]*summarise Tuesday's notes/);
    assert.match(judged[0]!, /CONCEPT PAGES IT OPENED: [^\\]*Personal/);
    [claim] = await claimsOn("Personal");
    assert.deepEqual([claim!["status"], claim!["assertedOnly"], claim!["unverified"], claim!["latest"].content, claim!["latest"].mode], ["supported", true, 0, "three lines", "asserted"]);
    assert.match(claim!["latest"].checkVersion, new RegExp(`^${CONCEPT_CHECK_WORKFLOW}@`));

    // Judged once per version of the page: the turn after it runs no judge.
    const again = await say("and Wednesday's", "c-2");
    assert.deepEqual((await verified(ORCHESTRATOR_WORKFLOW, again["runId"]))["checks"].map((k: any) => k.lastVerify), [{ skipped: "policy" }]);
    assert.equal(judged.length, 1);
  });

  it("a tree under review: each change is a proposal and the tree is as it was until a person accepts it", async () => {
    // What a page is about is a change to the tree like its text: a new page's link, and a call that only links.
    const [job, tone] = await backend.nodes.writeMany([
      { type: "StrutJob", data: { job_id: "j-1", title: "Monday's notes", started_at: 1766000000 } },
      { type: "Concept", data: { name: "Tone", docs: "Plain." } },
    ]);
    const root = (await (strut!.services as unknown as { knowledge: KnowledgeCapability }).knowledge.page("Personal"))!;
    await backend.edges.write({ edge: "PARENT_OF", source_ref_id: root.ref_id, target_ref_id: tone!.ref_id });
    // Handed over with what happened, so it may be linked. A personal strut's lists hide its jobs from the dream: nothing to link there.
    await setNodeProps(backend, job!.ref_id, { updated_at: Date.now() - 60 * 60_000 });
    if (!readers) [about, linkOnly] = [job!.ref_id, tone!.ref_id];
    const aboutJob = async () => {
      const { nodes, edges } = await backend.reader.neighbors(job!.ref_id, { edge_types: ["ABOUT"] });
      return edges.map((e) => nodes.find((n) => n.ref_id === e.source)?.properties?.["name"]).sort();
    };

    await say("summarise my notes from Monday");
    await say(SAID);
    const docsBefore = await docsOf("Personal");

    const run = await dream({ review: true });
    // The tools that change the tree say the change waits; the dream's own words hold either way.
    assert.match(tendTools, /knowledge_add_page[^]*PROPOSED, not run/);
    assert.ok(tendSystem.includes("Where a person reviews this tree, the answer says the change"));
    assert.deepEqual([run["output"]["review"], run["output"]["lessons"].length], [true, 1]);

    const { proposals } = await json<{ proposals: Array<Record<string, any>> }>(`/proposals?runId=${run["runId"]}`);
    assert.deepEqual(proposals.map((p) => [p["step"], p["status"]]), [...(readers ? [] : [["knowledge/edit-page", "pending"]]), ["knowledge/add-page", "pending"]], "newest first");
    assert.equal(await docsOf("Personal"), docsBefore);
    assert.equal(await docsOf("Summaries"), undefined);
    assert.deepEqual(await aboutJob(), [], "no link before a person's yes");
    assert.equal((await claimsOn("Personal"))[0]!["status"], "refuted");
    // Nothing in the tree changed under the dream's run, and its cycle says its changes waited.
    const commits = await commitsOf(run["runId"]);
    if (commits) assert.deepEqual(commits, []);
    assert.deepEqual((await cycles()).map((c) => [c["run"], c["review"]]), [[run["runId"], true]]);

    // A person accepts: the page lands, and the claim reads stale.
    const added = proposals.at(-1);
    const decided = await post(`/proposals/${added!["id"]}/decide`, { action: "accept" });
    assert.equal(decided["status"], "applied", JSON.stringify(decided).slice(0, 600));
    assert.equal(await docsOf("Personal"), docsBefore);
    assert.equal(await docsOf("Summaries"), NEW_DOCS);
    assert.equal((await claimsOn("Personal"))[0]!["status"], "stale");
    if (readers) return;
    assert.deepEqual(await aboutJob(), ["Summaries"], "accepted with its page; the other still waits");
    assert.equal((await post(`/proposals/${proposals[0]!["id"]}/decide`, { action: "accept" }))["status"], "applied");
    assert.deepEqual(await aboutJob(), ["Summaries", "Tone"]);
  });

  it("the dream deletes a page of the tree it tends at once, and one of another tree not at all; under review a person decides", async () => {
    const pages = await backend.nodes.writeMany(["Tone", "Length", "Cooking"].map((name) => ({ type: "Concept", data: { name, docs: `${name}.` } })));
    const [tone, length, cooking] = pages.map((p) => p!.ref_id) as [string, string, string];
    const { knowledge } = strut!.services as unknown as { knowledge: KnowledgeCapability };
    const root = (await knowledge.page("Personal"))!;
    for (const target_ref_id of [tone, length]) await backend.edges.write({ edge: "PARENT_OF", source_ref_id: root.ref_id, target_ref_id });
    lesson = false;
    await say("summarise my notes from Monday");
    drops = [cooking, root.ref_id, tone];
    await dream();
    assert.match(tendLast, /Nothing deleted: Cooking is not in the tree you tend, the Concepts under Personal/);
    assert.match(tendLast, /Nothing deleted: the text of Personal comes from git/);
    assert.deepEqual([await docsOf("Tone"), await docsOf("Length"), await docsOf("Cooking")], [undefined, "Length.", "Cooking."]);

    await say("and Tuesday's");
    drops = [cooking, length];
    const run = await dream({ review: true });
    const { proposals } = await json<{ proposals: Array<Record<string, any>> }>(`/proposals?runId=${run["runId"]}`);
    assert.deepEqual(proposals.map((p) => [p["step"], p["status"], p["title"]]), [["knowledge/delete-page", "pending", "Delete Concept: Length"]], "the refused one is no card");
    assert.equal(await docsOf("Length"), "Length.");
    assert.equal((await post(`/proposals/${proposals[0]!["id"]}/decide`, { action: "accept" }))["status"], "applied");
    assert.equal(await docsOf("Length"), undefined);
  });

  it("a page whose text comes from git is never changed by the dream, whatever the review says: on a strut with no checkout for it the change is skipped, and the tool says so", async () => {
    // `Assistant Conversations`, a page strut ships under `Dream` (not a root): from git.
    const seeded = (await backend.query(`MATCH ${backend.dialect.node("c", "Concept", { namespace: "$ns" })} WHERE c.name = 'Assistant Conversations' RETURN c.ref_id AS r, c.docs AS d`, { ns: backend.namespace }))[0]!;
    editSeeded = String(seeded["r"]);
    editSeededLine = String(seeded["d"]).split("\n")[0]!;
    for (const review of [false, true]) {
      await say(review ? "summarise Thursday's notes" : "summarise my notes from Monday");
      await say(SAID);
      const run = await dream({ review });
      // Skipped, in both modes: no proposal, the page as git has it, and the answer says why.
      assert.deepEqual((await json<{ proposals: unknown[] }>(`/proposals?runId=${run["runId"]}`)).proposals, []);
      assert.equal(await docsOf("Assistant Conversations"), seeded["d"]);
      assert.match(tendLast, /\\+"status\\+":\\+"skipped\\+"/);
      assert.match(tendLast, /comes from git \(strut\/concepts\/Assistant Conversations\.md, in github\.com\/stakwork\/strut\)/);
    }
  });

  it("in dev mode (a strut run from a git checkout of its pages, STRUT_DEV_CONCEPTS=1) that change is a proposal into the checkout instead, whatever the review says; accepted, the file is written and the page reloaded", async () => {
    // Strut's own pages in a scratch checkout: never this repository's src/concepts/.
    const repo = join(dir, "checkout");
    await cp(STRUT_CONCEPTS.dir, join(repo, "src", "concepts"), { recursive: true });
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    git("init", "--quiet");
    git("add", ".");
    git("commit", "--quiet", "-m", "pages");
    const shipped = { strut: STRUT_CONCEPTS.dir, personal: PERSONAL_CONCEPTS.dir };
    const savedDev = process.env["STRUT_DEV_CONCEPTS"];
    STRUT_CONCEPTS.dir = `${join(repo, "src", "concepts")}/`;
    PERSONAL_CONCEPTS.dir = `${join(repo, "src", "concepts", "personal")}/`;
    process.env["STRUT_DEV_CONCEPTS"] = "1";
    try {
      await strut!.close();
      strut = await createStrut({
        workspace: new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") }),
        store: new MemoryRunStore(),
        dataDir: dir,
        serveUi: false, enableChat: false, scheduler: false, stt: false, autoResume: false,
        job: false, builder: false, orchestrator: {}, concepts: { personal: true, claims: false },
        ...(readers ? { graphReaders: readers } : {}),
      });
      await strut.secretStore.set("STRUT_DEFAULT_MODEL", "anthropic/claude-sonnet-4-5");
      const seeded = (await backend.query(`MATCH ${backend.dialect.node("c", "Concept", { namespace: "$ns" })} WHERE c.name = 'Assistant Conversations' RETURN c.ref_id AS r, c.docs AS d`, { ns: backend.namespace }))[0]!;
      editSeeded = String(seeded["r"]);
      editSeededLine = String(seeded["d"]).split("\n")[0]!;
      const ids: string[] = [];
      for (const review of [false, true]) {
        await say(review ? "summarise Thursday's notes" : "summarise my notes from Monday");
        await say(SAID);
        const run = await dream({ review });
        // One proposal of the checkout's write, never one of the graph's edit; the page as git has it until a yes.
        const { proposals } = await json<{ proposals: Array<Record<string, any>> }>(`/proposals?runId=${run["runId"]}`);
        assert.deepEqual(proposals.map((p) => [p["step"], p["status"], p["input"]?.checkout, p["input"]?.pages?.map((x: any) => x.name)]), [["knowledge/write-pages", "pending", "strut", ["Assistant Conversations"]]]);
        assert.match(tendLast, /\\+"status\\+":\\+"pending\\+"/);
        assert.equal(await docsOf("Assistant Conversations"), seeded["d"]);
        ids.push(proposals[0]!["id"]);
      }
      const done = await post(`/proposals/${ids[0]}/decide`, { action: "accept" });
      assert.equal(done["status"], "applied", JSON.stringify(done["result"]).slice(0, 600));
      // Only the line the edit quoted changed: the rest of the page is as git had it.
      assert.equal(await docsOf("Assistant Conversations"), `${NEW_DOCS}\n${seeded["d"]}`);
      const file = await readFile(join(repo, "src", "concepts", "Assistant Conversations.md"), "utf-8");
      assert.ok(file.endsWith(`---\n${NEW_DOCS}\n${seeded["d"]}\n`) && file.includes("parent: Dream"), file);
      assert.match(git("status", "--porcelain"), /Assistant Conversations\.md/);
    } finally {
      STRUT_CONCEPTS.dir = shipped.strut;
      PERSONAL_CONCEPTS.dir = shipped.personal;
      if (savedDev === undefined) delete process.env["STRUT_DEV_CONCEPTS"];
      else process.env["STRUT_DEV_CONCEPTS"] = savedDev;
    }
  });

  it("knowledge/cycles answers strut's own page shown to an admin, and no one else: the lessons quote what people said", async () => {
    await say(SAID);
    const run = await dream();
    const page = (over: Record<string, unknown>) => ({ ...ADMIN_PAGE, app: { ...ADMIN_PAGE.app, ...over } });
    // A workflow's step or an agent's tool, a run the page launched, a member's page, a page strut did not ship.
    for (const ctx of [{}, { workflow: "some-flow", app: ADMIN_PAGE.app }, page({ admin: false }), page({ firstParty: false }), { workflow: RUN_STEP_FLOW }]) {
      await assert.rejects(async () => cyclesAs(ctx), /knowledge\/cycles is an admin's/, JSON.stringify(ctx));
    }
    // On a personal strut too: strut's own page reads the tree's namespace as its viewer (graph/scope.ts).
    assert.deepEqual((await cyclesAs(ADMIN_PAGE)).map((c) => [c["run"], c["lessons"].length]), [[run["runId"], 1]]);
  });

  it("a run the rule is not about is left unjudged: nothing is recorded, and the next run that opens the page is judged in its place", async () => {
    lesson = false;
    await say("hello");
    const knowledge = (strut!.services as unknown as { knowledge: KnowledgeCapability }).knowledge;
    const made = await knowledge.addClaim({ concept: "Personal", text: CLAIM });
    assert.ok("ok" in made);

    verdict = null;
    const a = await say("what time is it in Lisbon?");
    const passA = await verified(ORCHESTRATOR_WORKFLOW, a["runId"]);
    assert.deepEqual(passA["checks"].map((k: any) => k.lastVerify), [{ skipped: "cannot-launch", reason: "the check returned no { supports, content }" }]);
    assert.equal((await claimsOn("Personal"))[0]!["status"], "unknown");

    verdict = false;
    const b = await say("summarise my week");
    assert.deepEqual((await verified(ORCHESTRATOR_WORKFLOW, b["runId"]))["checks"].map((k: any) => k.lastVerify), [{ ran: true }]);
    assert.deepEqual([(await claimsOn("Personal"))[0]!["status"], (await claimsOn("Personal"))[0]!["latest"].content], ["refuted", "eight lines"]);

    // With nothing to learn, the dream writes nothing and still marks the turns read.
    const run = await dream();
    assert.deepEqual([run["output"]["turns"], run["output"]["lessons"]], [3, []]);
    assert.equal((await json<{ proposals: unknown[] }>(`/proposals?runId=${run["runId"]}`)).proposals.length, 0);
    assert.deepEqual(JSON.parse(await readFile(join(dir, "dream", "personal.json"), "utf-8")).marks, { "c-1": 2 });
  });

  it("what happened is read beside what was said: finished work with its page, its marks moved only once the agent finished; with no turns, that alone", async () => {
    lesson = false;
    const [job] = await backend.nodes.writeMany([{ type: "StrutJob", data: { job_id: "j-1", title: "Rename the price field", summary: "Closed unmerged", started_at: 1766000000 } }]);
    const when = Date.now() - 60 * 60_000;
    await setNodeProps(backend, job!.ref_id, { updated_at: when });
    const marks = async () => JSON.parse(await readFile(join(dir, "dream", "personal.json"), "utf-8").catch(() => "{}")) as { changes?: Record<string, { at: string }> };

    // A personal strut's lists keep strut's own records from a job, and the dream is one: nothing to read there.
    if (readers) {
      const none = await dream();
      assert.deepEqual([calls, none["output"]["changes"]], [[], 0]);
      return;
    }

    broken = true;
    calls = [];
    const failed = await runOf("dream", { input: {} });
    assert.equal(failed["status"], "error");
    assert.ok(calls.length > 0 && !(await marks()).changes, "a dream that failed marked nothing");

    broken = false;
    const run = await dream();
    assert.deepEqual(calls, ["tend"]);
    assert.ok(tendPrompt.includes("Rename the price field") && tendPrompt.includes(`ref ${job!.ref_id}`) && tendPrompt.includes("Closed unmerged"), "read again");
    assert.ok(tendSystem.includes('the \\"Finished Work\\" Concept') && tendSystem.includes("How work ended is in whether it landed."), "with the page that says how to read it");
    assert.ok(!tendSystem.includes('the \\"Assistant Conversations\\" Concept'), "nobody spoke: not the conversations' page");
    assert.ok(tendSystem.includes("## Events and goals"), "the rules for what happened");
    assert.deepEqual([run["output"]["root"], run["output"]["turns"], run["output"]["changes"]], ["Personal", 0, 1]);
    assert.ok(Date.parse((await marks()).changes!["StrutJob"]!.at) > when);
    const knowledge = (strut!.services as unknown as { knowledge: KnowledgeCapability }).knowledge;
    assert.deepEqual((await knowledge.opened("dream", run["runId"]))?.sort(), ["Dream", "Finished Work"]);
    assert.deepEqual((await cycles()).map((c) => [c["run"], c["status"], c["turns"], c["changes"]]), [[run["runId"], "success", 0, 1], [failed["runId"], "error", 0, undefined]]);

    await dream();
    assert.deepEqual(calls, [], "nothing changed since: no model is called");

    // Both at once: each source's page, and what each handed over.
    await setNodeProps(backend, job!.ref_id, { updated_at: Date.now() + 1000 });
    await say("hello");
    assert.deepEqual((await dream())["output"]["turns"], 1);
    assert.ok(tendSystem.includes('the \\"Assistant Conversations\\" Concept') && !tendPrompt.includes("Rename the price field"), "changed this minute: it waits for the next dream");
  });

  it("in a replay of a past job nothing of the dream runs: no model is called, no mark moves, and none of its writers changes the tree", async () => {
    await say("summarise my notes from Monday");
    await dream();
    await say("and Tuesday's");
    const file = join(dir, "dream", "personal.json");
    const marks = await readFile(file, "utf-8");
    const trial = { case: "c", claims: [], cut: new Date(Date.now() + 60_000).toISOString() };
    const registry = await createRegistry([]);
    const replay = (flow: Flow, input: unknown) =>
      runWorkflow(flow, input, registry as never, { services: strut!.services as never, store: new MemoryRunStore(), trial } as never);
    calls = [];
    const whole = await replay(await strut!.workspace.getWorkflow("dream"), {});
    assert.deepEqual([whole.status, calls], ["error", []]);
    assert.match(whole.error!.message, /dream\/root: refused: this run is a test of a past job/);

    // Each step by itself, as an agent that holds it would call it.
    const root = (await (strut!.services as unknown as { knowledge: KnowledgeCapability }).knowledge.page("Personal"))!;
    const [note] = await backend.nodes.writeMany([{ type: "Concept", data: { name: "Tone", description: "How we sound", docs: "Warm." } }]);
    await backend.edges.write({ edge: "PARENT_OF", source_ref_id: root.ref_id, target_ref_id: note!.ref_id });
    const claims = async () => (await claimsOn("Personal")).map((c) => c["text"]);
    const had = await claims();
    const steps: Array<[string, Record<string, unknown>]> = [
      ["dream/turns", { tree: "Personal" }],
      ["dream/changes", { tree: "Personal" }],
      ["dream/done", { tree: "Personal", cursor: { "c-1": 99 }, since: new Date().toISOString() }],
      ["knowledge/delete-page", { ref_id: note!.ref_id, reason: "It holds no more." }],
      ["knowledge/edit-page", { ref_id: note!.ref_id, node_data: { description: "How we speak" }, rationale: "Clearer." }],
      ["knowledge/add-page", { source_ref_id: root.ref_id, edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Length", description: "How long", docs: "Short." }, rationale: "New." }],
      ["knowledge/add-claim", { concept: "Personal", text: "Replies are warm" }],
    ];
    for (const [type, config] of steps) {
      const parsed = registry[type]!.input.safeParse(config);
      assert.ok(parsed.success, `${type}: ${JSON.stringify(parsed.error?.issues)}`);
      const r = await replay({ name: "dream", input: z.any(), steps: [{ id: "s", type, config }] } as unknown as Flow, {});
      assert.ok(r.status === "error" ? /refused/.test(r.error!.message) : /refused/.test(JSON.stringify(r.output)), `${type}: ${JSON.stringify(r).slice(0, 600)}`);
    }
    assert.equal(await readFile(file, "utf-8"), marks, "the live dream's marks are where they were");
    assert.deepEqual([await docsOf("Tone"), await docsOf("Length"), await claims()], ["Warm.", undefined, had]);
    assert.equal((await dream())["output"]["turns"], 1, "Tuesday's turn is still the live dream's to read");
  });

  it("the dream's rules are pages: the shipped ones a fixed base, the pages a workspace adds around them read and measured, another source swapped in by name", async () => {
    lesson = false;
    const knowledge = (strut!.services as unknown as { knowledge: KnowledgeCapability }).knowledge;
    const under = async (parent: string, data: Record<string, string>) => {
      const [node] = await backend.nodes.writeMany([{ type: "Concept", data }]);
      await backend.edges.write({ edge: "PARENT_OF", source_ref_id: (await knowledge.page(parent))!.ref_id, target_ref_id: node!.ref_id });
    };
    // What a workspace learns about learning is in pages around the shipped ones: one under the conversations'
    // page is listed with how to open it, the dream opens it, and its run records the page as followed.
    await under("Assistant Conversations", { name: "Quiet Corrections", description: "corrections made without saying no", docs: "A person rewriting the reply themselves is a correction." });
    await say("hello");
    openFirst = "Quiet Corrections";
    const around = await dream();
    assert.ok(tendSystem.includes("- Quiet Corrections — corrections made without saying no") && tendSystem.includes("graph_graph_get({ node_type: \\\"Concept\\\", name: \\\"<name>\\\""), "listed under the source, with how to open it");
    assert.deepEqual((await knowledge.opened("dream", around["runId"]))?.sort(), ["Assistant Conversations", "Dream", "Quiet Corrections"]);
    openFirst = "";

    // A second kind of source is a page under Dream: the dream reads it in place of the conversations' page.
    await under("Dream", { name: "Field Notes", description: "notes people wrote", docs: "Look for the lines a person underlined." });

    // A claim on the Dream page itself: what every dream must hold to.
    const rule = await knowledge.addClaim({ concept: "Dream", text: "A lesson quotes the person's own words" });
    assert.ok("ok" in rule);

    await say("hello");
    verdict = true;
    const run = await dream({ source: "Field Notes" });
    assert.ok(tendSystem.includes('the \\"Field Notes\\" Concept') && tendSystem.includes("Look for the lines a person underlined."), "the named source's page");
    assert.ok(!tendSystem.includes('the \\"Assistant Conversations\\" Concept'), "and not the conversations' page");
    assert.ok(tendSystem.includes("## Where a lesson goes"), "the Dream page is read whatever the source");
    assert.deepEqual((await knowledge.opened("dream", run["runId"]))?.sort(), ["Dream", "Field Notes"]);

    // The dream's run opened the Dream page, so the claim on it is judged against that run.
    const pass = await verified("dream", run["runId"]);
    assert.deepEqual(pass["checks"].map((k: any) => [k.path, k.lastVerify]), [["concept:Dream", { ran: true }]]);
    assert.match(judged.at(-1)!, /THE RULE: A lesson quotes the person's own words/);
    assert.equal((await claimsOn("Dream"))[0]!["status"], "supported");
  });

  it("the Knowledge door: a page as a tender reads it, one claim per sentence, a cap per run, words only about a run that opened the page; its writers are sealed", async () => {
    const knowledge = (strut!.services as unknown as { knowledge: KnowledgeCapability }).knowledge;
    const [child] = await backend.nodes.writeMany([{ type: "Concept", data: { name: "Communication Style", description: "tone", docs: "No greeting." } }]);
    const root = await knowledge.page("Personal");
    await backend.edges.write({ edge: "PARENT_OF", source_ref_id: root!.ref_id, target_ref_id: child!.ref_id });

    const made = await knowledge.addClaim({ concept: "Communication Style", text: "  Messages have no greeting  " }, { runId: "r1" });
    assert.ok("ok" in made && !made.existing);
    assert.deepEqual(await knowledge.addClaim({ concept: "Communication Style", text: "Messages have no greeting" }, { runId: "r1" }), { ok: true, id: (made as { id: string }).id, existing: true });
    assert.match(((await knowledge.addClaim({ concept: "Nope", text: "x" })) as { error: string }).error, /concept "Nope" is not in the graph/);
    assert.match(((await knowledge.addClaim({ concept: "Personal", text: "say {{ input.output }}" })) as { error: string }).error, /may not contain \{\{/);
    assert.match(((await knowledge.addClaim({ concept: "Personal", text: "  " })) as { error: string }).error, /text is empty/);

    // A page as a tender reads it: its own claims, and which of the pages under it carry any.
    const page = await knowledge.page("Personal");
    assert.deepEqual([page!.parents, page!.children.map((c) => [c.name, c.name === "Communication Style" ? c.description : undefined, ...(c.has_claims ? [true] : [])]), page!.claims], [[], [["Communication Style", "tone", true], ["Goals", undefined], ["Recent Events", undefined]], []]);
    const style = await knowledge.page("Communication Style");
    assert.deepEqual([style!.parents, style!.docs, style!.claims.map((c) => [c.text, c.status, c.speaker])], [["Personal"], "No greeting.", [["Messages have no greeting", "unknown", "ai"]]]);
    assert.equal(await knowledge.page("Nope"), null);
    const asStep = (await pageStep.run(pageStep.input.parse({ name: "Communication Style", text: true }), { services: strut!.services } as never)) as { text: string };
    assert.match(asStep.text, /^CONCEPT "Communication Style" \(ref_id [0-9a-f-]+\) — under "Personal"\ndescription: tone\ndocs:\n  \| No greeting\.\nConcepts under it: none\nclaims on it:\n  - [0-9a-z]{32} \[unknown\] "Messages have no greeting"$/);
    assert.match(String(await pageStep.run(pageStep.input.parse({ name: "Nope" }), { services: strut!.services } as never)), /no Concept named "Nope"/);

    // What a person said is evidence only about a run that opened the claim's page.
    const turn = await say("write to Sam");
    assert.deepEqual((await knowledge.opened(ORCHESTRATOR_WORKFLOW, turn["runId"]))!.sort(), ["Job", "Orchestrator", "Personal", "Workflow Builder"], "its own rules, and the three roots an orchestrator turn reads");
    assert.equal(await knowledge.opened(ORCHESTRATOR_WORKFLOW, "1"), null, "no such run: its log does not say");
    const unread = await knowledge.addEvidence({ claim: (made as { id: string }).id, workflow: ORCHESTRATOR_WORKFLOW, runId: turn["runId"], supports: false, said: "no greeting, I said" });
    assert.match((unread as { error: string }).error, /did not execute a subject of this claim[^]*only about a run that OPENED "Communication Style"/);
    const onRoot = await knowledge.addClaim({ concept: "Personal", text: "A turn that writes a message opens Communication Style" });
    const heard = await knowledge.addEvidence({ claim: (onRoot as { id: string }).id, workflow: ORCHESTRATOR_WORKFLOW, runId: turn["runId"], supports: false, said: "no greeting, I said", by: "evan" });
    assert.deepEqual([("ok" in heard && heard.concept), (await claimsOn("Personal"))[0]!["status"]], ["Personal", "refuted"]);

    // Every Concept that carries claims, with them: what the Knowledge app scans for the ones that do not hold.
    const claimed = await knowledge.claims();
    assert.deepEqual(
      claimed.map((c) => [c.concept, c.ref_id, c.claims.map((x) => [x.text, x.status])]),
      [
        ["Communication Style", child!.ref_id, [["Messages have no greeting", "unknown"]]],
        ["Personal", root!.ref_id, [["A turn that writes a message opens Communication Style", "refuted"]]],
      ],
    );
    assert.deepEqual(claimed[1]!.claims[0]!.latest, { content: "no greeting, I said", mode: "asserted", by: "evan" });
    assert.deepEqual(await claimsStep.run({}, { services: strut!.services } as never), { concepts: claimed });

    // The door reads the graph as it is, so each step first asks whether its CALLER may read where the tree is
    // kept: on a personal strut an app's page reads `shared` alone, and the tree is private.
    const fromApp = { services: strut!.services, app: { name: "notes", version: "v1" } } as never;
    if (readers) await assert.rejects(async () => pageStep.run(pageStep.input.parse({ name: "Personal" }), fromApp), /this caller may not read "private", where the Concept tree is kept \(an app's page reads only what an app may\)/);
    else assert.equal(((await pageStep.run(pageStep.input.parse({ name: "Personal" }), fromApp)) as { name: string }).name, "Personal");
    if (readers) await assert.rejects(async () => claimsStep.run({}, fromApp), /knowledge\/claims: this caller may not read "private"/);
    else assert.equal(((await claimsStep.run({}, fromApp)) as { concepts: unknown[] }).concepts.length, 2);
    // Strut's own page reads as its viewer (graph/scope.ts), so the Knowledge app shows the tree where an app may not.
    const fromOwn = { services: strut!.services, app: { name: "strut/knowledge", version: "v1", firstParty: true }, workflow: RUN_STEP_FLOW, path: RUN_STEP_FLOW } as never;
    assert.equal(((await pageStep.run(pageStep.input.parse({ name: "Personal" }), fromOwn)) as { name: string }).name, "Personal");
    assert.equal(((await claimsStep.run({}, fromOwn)) as { concepts: unknown[] }).concepts.length, 2);

    // One run adds at most so many claims.
    for (let i = 0; i < KNOWLEDGE_CLAIMS_PER_RUN; i++) assert.ok("ok" in (await knowledge.addClaim({ concept: "Personal", text: `rule ${i}` }, { runId: "r2" })));
    assert.match(((await knowledge.addClaim({ concept: "Personal", text: "one more" }, { runId: "r2" })) as { error: string }).error, /already added 10 claims/);

    // The door is the dream's alone: its writers, and the reader of every conversation, are sealed from the meta surface.
    const patterns = sealedStepPatterns({});
    const registry = { [addClaimStep.type]: addClaimStep, [addEvidenceStep.type]: addEvidenceStep, [turnsStep.type]: turnsStep, [doneStep.type]: doneStep, [pageStep.type]: pageStep, [claimsStep.type]: claimsStep } as never;
    assert.deepEqual(
      ["knowledge/add-claim", "knowledge/add-evidence", "dream/turns", "dream/done", "knowledge/page", "knowledge/claims"].map((t) => isSealedStep(t, registry, patterns)),
      [true, true, true, true, false, false],
    );
    // The door stays the dream's. What the person's assistant and a job hold
    // of `knowledge/` is the two steps a page is changed with, each a
    // proposal the person accepts (2026-11-25: changing a page is the
    // assistant's to do when asked, and a job records a new kind); never
    // the claims' writers, the tender's read, or the dream's own steps.
    // A job also tests a change to a page (the `Testing a Page Change`
    // kind, 2026-12-18): the page's checks, past jobs as cases, the test and
    // its result, which spend only a budget the person gave; a new check is
    // a card, as a page is.
    const PAGE_TOOLS = ["knowledge/edit-page", "knowledge/add-page"];
    const TEST_TOOLS = ["knowledge/checks", "knowledge/add-check", "knowledge/cases", "knowledge/test", "knowledge/test-result", "knowledge/sample"];
    const ASKED = [...PAGE_TOOLS, "knowledge/add-check"];
    for (const seed of ["job", "orchestrator", "builder"]) {
      const text = await readFile(new URL(`../workflows/${seed}.yaml`, import.meta.url), "utf-8");
      const { tools, approve = [] } = (yaml.load(text) as { params: { tools: string[]; approve?: string[] } }).params;
      const held = tools.filter((t) => t.startsWith("knowledge/") || t.startsWith("dream/"));
      assert.deepEqual(held, seed === "builder" ? [] : seed === "job" ? [...PAGE_TOOLS, ...TEST_TOOLS] : PAGE_TOOLS, `${seed}: the page steps (a job's test steps too), never the Knowledge door`);
      for (const t of held.filter((x) => ASKED.includes(x))) assert.ok(approve.includes(t), `${seed} asks the person before ${t}`);
    }
  });
});
