/**
 * An admin asks the assistant about work a package keeps
 * (plans/admin-asks-assistant.md): the package's page names its steps, and
 * the assistant runs them BY NAME (`meta/run-step`).
 *
 * - `isAdmin(ctx)`, exported from "strut": an admin-only step answers an
 *   admin's turn and a job that turn started, and refuses a member, a peer
 *   and a launch that says nothing of a role.
 * - A step that declares `approver` is PROPOSED by name, never run: a card,
 *   `admin_required:` for a member, applied on an admin's yes.
 * - In the assistant's own turn a step runs by name only when it reads;
 *   a job runs any step by name, as before.
 *
 * The "turn" here is a workflow named as the assistant's is, whose one step
 * calls `meta/run-step` the way an agent's tool call does: no model.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineStep, type AppRef, type StepContext } from "./core.js";
import { createStrut, type Strut } from "./createStrut.js";
import { isAdmin, ORCHESTRATOR_WORKFLOW } from "./index.js";
import { listProposals, proposalsRoot, readProposal } from "./proposals.js";
import { createRegistry } from "./steps/registry.js";
import { MemoryRunStore } from "./store.js";
import { WorkspaceManager } from "./workspace.js";

const KEYS = ["STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY", "STRUT_HOST_KEYS"];
const JAMIE: AppRef = { name: "strut/jamie", version: "v1", firstParty: true };

describe("an admin asks the assistant: a package's steps, by name", () => {
  let dir: string;
  let strut: Strut;
  const saved: Record<string, string | undefined> = {};
  /** What each by-name call answered, in order: [workflow, answer]. */
  let answers: Array<[string, any]>;
  let granted: Array<{ actor: string; skill: string; by?: string; proposal?: string }>;
  let poked: number;

  // An admin-only READ, as a package's is: it asks strut who its person is.
  const books = defineStep({
    type: "dev/books",
    effect: "read",
    input: z.object({}),
    output: z.any(),
    async run(_cfg, ctx) {
      if ((await isAdmin(ctx)) !== true) throw new Error("admin_only: books is for an admin");
      return { waiting: 3 };
    },
  });
  // A WRITE only an admin allows: it runs as the apply of their yes alone.
  const grant = defineStep({
    type: "dev/grant",
    effect: "write",
    description: "Gives a worker a kind of work.",
    approver: "admin",
    input: z.object({ actor: z.string(), skill: z.string() }),
    output: z.any(),
    async describe(cfg) {
      return { title: `Give ${cfg.actor} the ${cfg.skill} work` };
    },
    async run(cfg, ctx) {
      if (!ctx.proposal) throw new Error("admin_only: grant runs on an admin's yes");
      granted.push({ ...cfg, ...(ctx.actor ? { by: ctx.actor } : {}), proposal: ctx.proposal.id });
      return { granted: true };
    },
  });
  // A write nobody is asked about.
  const poke = defineStep({
    type: "dev/poke",
    effect: "write",
    input: z.object({}),
    output: z.any(),
    async run() {
      poked++;
      return { poked };
    },
  });
  // The agent's tool call, with no model: `meta/run-step` run with the
  // context an agent's tools get. `job`: start a job first, as a turn does.
  const byName = defineStep({
    type: "dev/by-name",
    input: z.object({ calls: z.array(z.object({ type: z.string(), config: z.record(z.string(), z.any()).optional(), rationale: z.string().optional() })).default([]), job: z.any().optional() }),
    output: z.any(),
    async run(cfg, ctx) {
      const runStep = ctx.registry!["meta/run-step"]!;
      let n = 0;
      for (const call of cfg.calls) {
        const tool: StepContext = { ...ctx, agentTool: true, path: `${ctx.path}/${String(++n).padStart(3, "0")}-meta_run_step` };
        answers.push([ctx.workflow ?? "", await runStep.run(runStep.input.parse(call), tool)]);
      }
      if (cfg.job) {
        const jobs = (ctx.services as { jobs: { launch(o: unknown): Promise<unknown> } }).jobs;
        await jobs.launch({ job: `j-${ctx.runId}`, workflow: "job", input: cfg.job, from: ctx.runId, ...(ctx.actor ? { actor: ctx.actor } : {}) });
      }
      return {};
    },
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-admin-asks-"));
    answers = [];
    granted = [];
    poked = 0;
    for (const k of KEYS) saved[k] = process.env[k];
    process.env["STRUT_API_KEY"] = "api";
    process.env["STRUT_PEER_KEY"] = "peer";
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      dataDir: dir,
      registry: await createRegistry([books, grant, poke, byName]),
      store: new MemoryRunStore(),
      serveUi: false, enableChat: false, scheduler: false, systemWorkflows: false, job: false, orchestrator: false, builder: false,
    });
    const turn = (name: string) => `name: ${name}\npeer: true\ninput:\n  calls: { type: json, required: false }\n  job: { type: json, required: false }\nsteps:\n  - id: turn\n    type: dev/by-name\n    config:\n      calls: "{{ input.calls }}"\n      job: "{{ input.job }}"\n`;
    await strut.workspace.publishWorkflow(ORCHESTRATOR_WORKFLOW, "v1", turn(ORCHESTRATOR_WORKFLOW));
    await strut.workspace.publishWorkflow("job", "v1", turn("job"));
  });
  afterEach(async () => {
    await strut?.close();
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await rm(dir, { recursive: true, force: true });
  });

  const wait = async (n: number) => {
    for (let i = 0; i < 300 && answers.length < n; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(answers.length, n, JSON.stringify(answers));
    return answers.splice(0);
  };
  /** A turn the assistant's own page launched for `actor`: an admin's, or a member's. */
  const pageTurn = async (actor: string, admin: boolean, input: Record<string, unknown>) => {
    const runs = (strut.services as unknown as { runs: { launch(q: unknown, by: unknown): Promise<{ runId: string }> } }).runs;
    return runs.launch({ workflow: ORCHESTRATOR_WORKFLOW, input }, { actor, principal: actor, app: admin ? { ...JAMIE, admin: true } : JAMIE });
  };
  const req = (path: string, bearer: string, o: { actor?: string; body?: unknown } = {}) =>
    strut.app.request(path, {
      method: o.body ? "POST" : "GET",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", ...(o.actor ? { "x-strut-actor": o.actor } : {}) },
      ...(o.body ? { body: JSON.stringify(o.body) } : {}),
    });
  const READ = { type: "dev/books" };
  const GRANT = { type: "dev/grant", config: { actor: "ana", skill: "dissertation" }, rationale: "Ana asked to scan dissertations." };

  it("an admin's turn reads by name, and so does a job it started; a member's, a peer's and a launch with the key are refused", async () => {
    await pageTurn("evan", true, { calls: [READ], job: { calls: [READ] } });
    const [turn, job] = await wait(2);
    assert.deepEqual(turn, [ORCHESTRATOR_WORKFLOW, { status: "success", output: { waiting: 3 } }], "the answer alone: no run id, no events");
    assert.equal(job![0], "job");
    assert.equal(job![1].status, "success", JSON.stringify(job));
    assert.deepEqual(job![1].output, { waiting: 3 });
    assert.ok(Array.isArray(job![1].events), "a job's by-name run answers as it always did");

    await pageTurn("mel", false, { calls: [READ], job: { calls: [READ] } });
    for (const [, out] of await wait(2)) assert.match(JSON.stringify(out), /admin_only: books is for an admin/);

    const peer = await req(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, "peer", { actor: "ann", body: { input: { calls: [READ] } } });
    assert.equal(peer.status, 202, await peer.clone().text());
    assert.match((await wait(1))[0]![1].error, /admin_only/, "a person token names a person, never their role");

    const keyed = await req(`/workflows/${ORCHESTRATOR_WORKFLOW}/run`, "api", { actor: "evan", body: { input: { calls: [READ] } } });
    assert.equal(keyed.status, 202);
    assert.match((await wait(1))[0]![1].error, /admin_only/, "nothing says who they are: not known to be an admin");
  });

  it("a step only an admin allows is proposed by name, never run: a card, applied on an admin's yes", async () => {
    await pageTurn("evan", true, { calls: [GRANT] });
    const out = (await wait(1))[0]![1];
    assert.equal(out.status, "pending", JSON.stringify(out));
    assert.equal(out.title, "Give ana the dissertation work");
    assert.match(out.note, /^PROPOSED, not run/);
    assert.deepEqual(granted, [], "nothing changed");
    const rec = (await readProposal(proposalsRoot(dir), out.proposal))!;
    assert.equal(rec.step, "dev/grant");
    assert.equal(rec.approver, "admin");
    assert.deepEqual(rec.input, { actor: "ana", skill: "dissertation" });
    assert.equal(rec.rationale, "Ana asked to scan dissertations.");
    assert.equal(rec.by.workflow, ORCHESTRATOR_WORKFLOW);
    assert.equal(rec.by.actor, "evan");

    const applied = await req(`/proposals/${out.proposal}/decide`, "api", { actor: "evan", body: { action: "accept" } });
    assert.equal(applied.status, 200, await applied.clone().text());
    assert.deepEqual(granted, [{ actor: "ana", skill: "dissertation", by: "evan", proposal: out.proposal }]);
  });

  it("a member's turn proposes nothing (admin_required); a bad config proposes nothing; a job proposes as a turn does", async () => {
    await pageTurn("mel", false, { calls: [GRANT] });
    assert.match((await wait(1))[0]![1].error, /^Nothing was proposed — admin_required: dev\/grant is an admin's decision/);
    await pageTurn("evan", true, { calls: [{ type: "dev/grant", config: { actor: "ana" } }] });
    assert.match((await wait(1))[0]![1].error, /^Nothing was proposed — invalid config for "dev\/grant"/);
    assert.deepEqual(await listProposals(proposalsRoot(dir)), []);

    await pageTurn("evan", true, { job: { calls: [GRANT] } });
    const [workflow, out] = (await wait(1))[0]!;
    assert.equal(workflow, "job");
    assert.equal(out.status, "pending", JSON.stringify(out));
    assert.deepEqual(granted, []);
  });

  it("in the turn a step runs by name only when it reads; a job runs any step by name, as before", async () => {
    await pageTurn("evan", true, { calls: [{ type: "dev/poke" }, { type: "dev/none" }], job: { calls: [{ type: "dev/poke" }] } });
    const [poke1, none, inJob] = await wait(3);
    assert.match(poke1![1].error, /^Nothing was run — "dev\/poke" does more than read.*Running it is a job's/);
    assert.match(none![1].error, /^Nothing was run — no step "dev\/none" here/);
    assert.equal(inJob![0], "job");
    assert.equal(inJob![1].status, "success", JSON.stringify(inJob));
    assert.equal(poked, 1, "the job's alone");
  });
});
