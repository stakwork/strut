import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createRegistry } from "./steps/registry.js";
import { createStrut, type Strut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { defineStep, type RunEvent, type StepContext } from "./core.js";
import { buildRegistryTools } from "./steps/core/agent.js";
import {
  GATE_NOTE,
  PROPOSAL_RESULT_PREFIX,
  briefOf,
  decideProposal,
  decides,
  proposalEnd,
  threadOf,
  listProposals,
  pageSees,
  proposalResultLines,
  proposalsCapability,
  proposalsRoot,
  readProposal,
  requireApproval,
  type Proposal,
} from "./proposals.js";
import { linkChallenge, personToken } from "./auth.js";
import { secp256k1 } from "@noble/curves/secp256k1";
import { lnSign } from "./test-util/public-door.js";
import { readRunStart } from "./journal.js";
import { publicEvent } from "./public-surface.js";
import { jobRoot, readJobRecord, type JobUpdateInput } from "./jobs.js";
import { RUN_STEP_FLOW } from "./run-step.js";
import { proposerOf } from "./steps/lib/knowledge/_shared.js";

// Proposals (plans/proposals.md): the gate on an agent's tool, the record,
// the decision that applies the step in code, what the thread is told.

/** A step that writes something: what the gate holds back. */
let calls: Array<{ cfg: unknown; ctx: StepContext }> = [];
let failNext = false;
const write = defineStep({
  type: "dev/write",
  description: "Write a thing to the store. More words about how.",
  input: z.object({ name: z.string(), n: z.number().int().default(1) }),
  output: z.any(),
  async run(cfg, ctx) {
    calls.push({ cfg, ctx });
    if (failNext) {
      failNext = false;
      throw new Error("the store is away");
    }
    return { wrote: cfg.name, n: cfg.n };
  },
});
const registry = { "dev/write": write };

describe("proposals", () => {
  let dir = "";
  let updates: Array<{ job: string; update: JobUpdateInput }> = [];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-proposals-"));
    calls = [];
    updates = [];
    failNext = false;
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const cap = () => proposalsCapability(dir, { notify: (job, update) => updates.push({ job, update }) });

  it("strut's own page shows its viewer their own, and an admin what no conversation made (the dream's); a workflow filter lists one workflow's", async () => {
    const theirs = { workflow: "orchestrator", runId: "1", path: "o/a", actor: "alice", session: "alice/c1" };
    const dreams = { workflow: "dream", runId: "2", path: "dream/tend" };
    const hers = { by: theirs };
    const unthreaded = { by: dreams };
    assert.deepEqual([pageSees(hers, { actor: "alice" }), pageSees(hers, { actor: "bob" }), pageSees(hers, { actor: "bob", admin: true })], [true, false, false], "another person's conversation, admin or not");
    assert.deepEqual([pageSees(unthreaded, { actor: "bob" }), pageSees(unthreaded, { actor: "bob", admin: true }), pageSees(unthreaded, { admin: true })], [false, true, true]);
    // A run a person launched outside any conversation is no one's thread: an admin's to see.
    assert.equal(pageSees({ by: { ...dreams, actor: "alice" } }, { actor: "bob", admin: true }), true);

    const c = cap();
    const a = await c.propose({ step: "dev/write", input: { name: "a", n: 1 }, title: "A", by: theirs });
    const b = await c.propose({ step: "dev/write", input: { name: "b", n: 1 }, title: "B", by: dreams });
    assert.deepEqual((await c.list({ workflow: "dream" })).map((p) => p.id), [b.id]);
    assert.deepEqual((await c.list({ workflow: "orchestrator", status: "pending" })).map((p) => p.id), [a.id]);
    assert.deepEqual(await c.list({ workflow: "nope" }), []);
  });
  const root = () => proposalsRoot(dir);

  /** The agent's tool ctx: the run, the job, the journal slice. */
  const ctx = (extra: Partial<StepContext> = {}, events: RunEvent[] = []): StepContext => ({
    runId: "r1",
    path: "wf/turn",
    scope: {},
    input: undefined,
    emit: async (e) => void events.push(e),
    services: { proposals: cap() },
    registry,
    job: "j1",
    actor: "ann",
    principal: "ann",
    ...extra,
  });
  type Tool = { description: string; inputSchema: z.ZodTypeAny; execute: (input: unknown, o?: { strutToolPath?: string }) => Promise<unknown> };
  const gated = (c: StepContext) =>
    buildRegistryTools(["dev/write"], registry, c, (d: unknown) => d, { approve: new Set(["dev/write"]), session: "s1" })["dev_write"] as Tool;

  it("a newer card REPLACES a waiting one of the same step in the same thread: strut closes it, and the thread is left with one", async () => {
    const c = proposalsCapability(dir, { notify: (job, update) => updates.push({ job, update }), conversationOf: async (runId) => (runId === "r9" ? undefined : "ann/c1") });
    const by = (runId: string, extra: Record<string, string> = {}) => ({ workflow: "builder", runId, path: "builder/turn", job: "j1", ...extra });
    const first = await c.propose({ step: "dev/write", input: { name: "a" }, title: "A", by: by("r1") });
    assert.deepEqual((await c.waiting!("dev/write", { runId: "r2" })).map((p) => p.id), [first.id], "what a step may build on: this thread's waiting cards of the step");
    assert.deepEqual(await c.waiting!("dev/other", { runId: "r2" }), []);
    updates = [];
    const second = await c.propose({ step: "dev/write", input: { name: "b" }, title: "B", by: by("r2"), replaces: first.id });
    const old = (await c.get(first.id))!;
    assert.deepEqual([old.status, old.replacedBy, old.decision?.by, old.decision?.reason], ["rejected", second.id, "strut", "Replaced by a newer card"]);
    assert.ok(old.reportedAt, "the proposer is not told of the replacement it made");
    assert.equal(briefOf(old).replacedBy, second.id, "a host reads it off the brief, and leaves the card out");
    assert.equal((await c.get(second.id))!.replaces, first.id);
    assert.deepEqual(updates.map((u) => [u.update.state, u.update.url]), [["pending", `/proposals/${second.id}`], ["rejected", `/proposals/${first.id}`]], "the job is told of both");
    assert.deepEqual((await c.waiting!("dev/write", { runId: "r2" })).map((p) => p.id), [second.id]);
    // Only a PENDING one, of the SAME step, in the SAME thread.
    const theirs = await c.propose({ step: "dev/write", input: {}, title: "C", by: by("r3", { conversation: "bob/c2" }) });
    const d = await c.propose({ step: "dev/write", input: {}, title: "D", by: by("r4"), replaces: theirs.id });
    assert.equal((await c.get(theirs.id))!.status, "pending", "another thread's card is not this one's to close");
    assert.equal(d.replaces, undefined, "`replaces` only when a card was in fact closed");
    const other = await c.propose({ step: "dev/other", input: {}, title: "E", by: by("r5") });
    await c.propose({ step: "dev/write", input: {}, title: "F", by: by("r6"), replaces: other.id });
    assert.equal((await c.get(other.id))!.status, "pending", "another step's card is not replaced");
    await c.propose({ step: "dev/write", input: {}, title: "G", by: by("r7"), replaces: first.id });
    assert.equal((await c.get(first.id))!.replacedBy, second.id, "a closed card stays as it was closed");
    // No thread known: the run's job's (a job is one thread's); neither, none.
    assert.ok((await c.waiting!("dev/write", { runId: "r9", job: "j1" })).length > 0);
    assert.deepEqual(await c.waiting!("dev/write", { runId: "r9" }), []);
  });

  it("a gated tool records a proposal instead of running the step, journals the call, tells the job", async () => {
    const events: RunEvent[] = [];
    const tool = gated(ctx({}, events));
    assert.ok(tool.description.endsWith(GATE_NOTE));
    assert.ok("rationale" in (tool.inputSchema as z.ZodObject<z.ZodRawShape>).shape);

    const out = (await tool.execute({ name: "x", rationale: "because" }, { strutToolPath: "wf/turn/001-dev_write" })) as Record<string, unknown>;
    assert.equal(out["status"], "pending");
    assert.equal(out["step"], "dev/write");
    assert.equal(out["url"], `/proposals/${out["proposal"]}`);
    assert.deepEqual(calls, [], "the step did not run");

    const rec = (await readProposal(root(), out["proposal"] as string))!;
    assert.deepEqual(rec.input, { name: "x", n: 1 }, "the step's schema parsed it; rationale is not in the input");
    assert.equal(rec.rationale, "because");
    assert.equal(rec.title, "Write a thing to the store.");
    assert.deepEqual(rec.by, { workflow: "wf", runId: "r1", path: "wf/turn/001-dev_write", job: "j1", session: "s1", actor: "ann", principal: "ann" });
    assert.deepEqual(events.map((e) => [e.type, e.path, e.output]), [["step.end", "wf/turn#001-dev_write", { proposal: rec.id }]]);
    assert.deepEqual(updates.map((u) => [u.job, u.update.kind, u.update.state, u.update.url]), [["j1", "proposal", "pending", `/proposals/${rec.id}`]]);
  });

  it("records the run's workflow, slashes included — not the path's first segment", async () => {
    const tool = gated(ctx({ runId: "r7", path: "acme/linear/sync/turn", workflow: "acme/linear/sync" }));
    const out = (await tool.execute({ name: "x" }, { strutToolPath: "acme/linear/sync/turn/001-dev_write" })) as Record<string, unknown>;
    const rec = (await readProposal(root(), out["proposal"] as string))!;
    assert.equal(rec.by.workflow, "acme/linear/sync");
    assert.equal(rec.by.path, "acme/linear/sync/turn/001-dev_write");
  });

  it("proposals made in one millisecond — an agent's parallel calls — list in the order they were made", async () => {
    const made = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        cap().propose({ step: "dev/write", input: { name: `n${i}`, n: 1 }, title: "Write a thing.", by: { workflow: "wf", runId: "r1", path: `wf/turn/${i}`, session: "s1" } }),
      ),
    );
    const listed = await listProposals(root(), { session: "s1" });
    assert.deepEqual(listed.map((p) => p.id), made.map((p) => p.id).reverse(), "newest first");
    assert.ok(made.every((p, i) => i === 0 || p.createdAt > made[i - 1]!.createdAt), "each stamped after the one before");
  });

  it("a resumed turn making the same call gets the proposal it made; a bad input is refused before any record", async () => {
    const first = (await gated(ctx()).execute({ name: "x" }, { strutToolPath: "wf/turn/001-dev_write" })) as { proposal: string };
    const again = (await gated(ctx({ journal: { "wf/turn#001-dev_write": { proposal: first.proposal } } })).execute({ name: "x" }, { strutToolPath: "wf/turn/001-dev_write" })) as { proposal: string };
    assert.equal(again.proposal, first.proposal);
    assert.equal((await listProposals(root())).length, 1);

    const bad = await gated(ctx()).execute({ name: 7 }, { strutToolPath: "wf/turn/002-dev_write" });
    assert.match(String(bad), /^Error: invalid input for "dev\/write"/);
    assert.equal((await listProposals(root())).length, 1);
  });

  describe("deciding", () => {
    let p: Proposal;
    beforeEach(async () => {
      p = await cap().propose({ step: "dev/write", input: { name: "x", n: 1 }, title: "Write a thing.", by: { workflow: "wf", runId: "r1", path: "wf/turn/001-dev_write", job: "j1", session: "s1", principal: "ann" } });
      updates = [];
    });
    const deps = () => ({ registry, services: { secrets: { get: async () => undefined, forPrincipal: (who: string) => ({ get: async () => `secret-of-${who}` }) } }, notify: (job: string, update: JobUpdateInput) => updates.push({ job, update }) });

    it("accept runs the step then and there, the decider as actor, the proposer's principal binding its secrets", async () => {
      const out = await decideProposal(root(), p.id, { action: "accept", by: "bob" }, deps());
      assert.equal(out.status, 200);
      const rec = out.body as Proposal;
      assert.equal(rec.status, "applied");
      assert.deepEqual(rec.result?.output, { wrote: "x", n: 1 });
      assert.equal(rec.decision?.by, "bob");
      assert.equal(calls.length, 1);
      const c = calls[0]!.ctx;
      assert.equal(c.actor, "bob");
      assert.equal(c.principal, "ann");
      assert.equal(c.job, "j1");
      assert.equal(c.runId, `proposal:${p.id}`);
      assert.equal(await (c.services as { secrets: { get: (n: string) => Promise<string> } }).secrets.get("X"), "secret-of-ann");
      assert.deepEqual(updates.map((u) => u.update.state), ["accepted", "applied"]);

      const twice = await decideProposal(root(), p.id, { action: "accept" }, deps());
      assert.equal(twice.status, 409);
      assert.equal(calls.length, 1, "a decided proposal is never applied twice");
    });

    it("edits are merged and re-validated by the step's schema; a bad edit leaves it pending", async () => {
      const bad = await decideProposal(root(), p.id, { action: "accept", input: { n: "many" } }, deps());
      assert.equal(bad.status, 400);
      assert.equal((await readProposal(root(), p.id))!.status, "pending");
      assert.equal(calls.length, 0);

      const ok = await decideProposal(root(), p.id, { action: "accept", input: { n: 5 } }, deps());
      assert.equal((ok.body as Proposal).status, "applied");
      assert.deepEqual(calls[0]!.cfg, { name: "x", n: 5 });
      assert.deepEqual((ok.body as Proposal).decision?.input, { n: 5 });
    });

    it("inline card edits (`decision.edits`) validate required fields, run `applyEdits`, and rebuild `card` on accept", async () => {
      const editableStep = defineStep({
        type: "dev/note",
        input: z.object({ title: z.string(), body: z.string() }),
        output: z.any(),
        async describe(cfg) {
          return {
            title: `Add note: ${cfg.title}`,
            fields: [{ label: "Body", value: cfg.body }],
            editable: [
              { key: "title", label: "Title", value: cfg.title, required: true },
              { key: "body", label: "Body", value: cfg.body, kind: "multiline" },
            ],
          };
        },
        applyEdits(cfg, _ctx, edits) {
          return { ...cfg, title: (edits["title"] ?? "").trim(), body: (edits["body"] ?? "").trim() };
        },
        async run(cfg) {
          return { saved: cfg };
        },
      });
      const card = {
        v: 1 as const,
        title: "Add note: Draft",
        fields: [{ label: "Body", value: "Old" }],
        actions: { accept: "Accept", reject: "Reject" },
        full: true,
        editable: [
          { key: "title", label: "Title", value: "Draft", required: true },
          { key: "body", label: "Body", value: "Old", kind: "multiline" as const },
        ],
      };
      const q = await cap().propose({ step: "dev/note", input: { title: "Draft", body: "Old" }, title: card.title, card, by: { workflow: "wf", runId: "r1", path: "wf/turn/002", session: "s1" } });
      const d = { ...deps(), registry: { "dev/note": editableStep } };

      const empty = await decideProposal(root(), q.id, { action: "accept", edits: { title: "  ", body: "New" } }, d);
      assert.equal(empty.status, 400);
      assert.match((empty.body as { error: string }).error, /Title cannot be empty/);
      assert.equal((await readProposal(root(), q.id))!.status, "pending");

      const applied = await decideProposal(root(), q.id, { action: "accept", edits: { title: "Final", body: "Updated body" } }, d);
      assert.equal(applied.status, 200);
      const out = applied.body as Proposal;
      assert.equal(out.status, "applied");
      assert.deepEqual(out.decision?.edits, { title: "Final", body: "Updated body" });
      assert.deepEqual(out.result?.output, { saved: { title: "Final", body: "Updated body" } });
      assert.equal(out.title, "Add note: Final");
      assert.equal(out.card?.title, "Add note: Final");
      assert.deepEqual(out.card?.fields, [{ label: "Body", value: "Updated body" }]);
    });

    it("a final decision tells `decided` once: the rejection, the applied apply, the failed apply — never the accepted state in between", async () => {
      const seen: string[] = [];
      const d = { ...deps(), decided: (q: Proposal) => void seen.push(q.status) };
      failNext = true;
      await decideProposal(root(), p.id, { action: "accept" }, d);
      await decideProposal(root(), p.id, { action: "accept" }, d);
      const q = await cap().propose({ step: "dev/write", input: { name: "y" }, title: "Write y.", by: { workflow: "wf", runId: "r1", path: "wf/turn/002", session: "s1" } });
      await decideProposal(root(), q.id, { action: "reject", reason: "no" }, d);
      assert.deepEqual(seen, ["failed", "applied", "rejected"]);
    });

    it("proposalEnd: the decision's [proposal-result] line, the proposing run and job, no actor; a job's card names its job, for the conversation it wakes", async () => {
      const out = await decideProposal(root(), p.id, { action: "reject", reason: "not that one", by: "bob" }, deps());
      const decided = out.body as Proposal;
      const e = proposalEnd(decided);
      assert.deepEqual([e.runId, e.job, e.status, e.actor], ["r1", "j1", "rejected", undefined]);
      assert.deepEqual(e.proposal, { id: p.id, status: "rejected", line: proposalResultLines([decided])[0] });
      assert.equal(threadOf(decided), "s1");
      // Made in a job a conversation started: the conversation hears it, told which job waits on it.
      const q = await cap().propose({ step: "dev/write", input: { name: "y" }, title: "Write y.", by: { workflow: "job", runId: "r2", path: "job/agent", job: "j2", session: "j2", conversation: "ann/c1" } });
      const applied = (await decideProposal(root(), q.id, { action: "accept" }, deps())).body as Proposal;
      assert.equal(threadOf(applied), "ann/c1");
      assert.equal(proposalEnd(applied).proposal?.line, `${proposalResultLines([applied])[0]} · job j2`);
    });

    it("reject runs nothing and keeps the reason; a rejected proposal is final", async () => {
      const out = await decideProposal(root(), p.id, { action: "reject", reason: "not that one", by: "bob" }, deps());
      assert.equal((out.body as Proposal).status, "rejected");
      assert.equal((out.body as Proposal).decision?.reason, "not that one");
      assert.equal(calls.length, 0);
      assert.equal((await decideProposal(root(), p.id, { action: "accept" }, deps())).status, 409);
      assert.equal((await decideProposal(root(), p.id, { action: "reject" }, deps())).status, 409);
    });

    it("a failed apply keeps the decision and may be accepted again; an unknown step cannot be applied", async () => {
      failNext = true;
      const failed = await decideProposal(root(), p.id, { action: "accept" }, deps());
      assert.equal((failed.body as Proposal).status, "failed");
      assert.equal((failed.body as Proposal).result?.error, "the store is away");
      const retried = await decideProposal(root(), p.id, { action: "accept" }, deps());
      assert.equal((retried.body as Proposal).status, "applied");
      assert.equal(calls.length, 2);

      const other = await cap().propose({ step: "dev/gone", input: {}, title: "Gone.", by: { workflow: "wf", runId: "r1", path: "wf/turn/002-dev_gone" } });
      const no = await decideProposal(root(), other.id, { action: "accept" }, deps());
      assert.equal(no.status, 400);
      assert.equal((await readProposal(root(), other.id))!.status, "pending");
      assert.equal((await decideProposal(root(), "nope-nope-nope", { action: "accept" }, deps())).status, 404);
    });

    it("the thread is told once: the decided proposals it has not seen, as lines, then marked", async () => {
      await decideProposal(root(), p.id, { action: "reject", reason: "later" }, deps());
      const q = await cap().propose({ step: "dev/write", input: { name: "y", n: 1 }, title: "Write a thing.", by: { workflow: "wf", runId: "r2", path: "wf/turn/001-dev_write", session: "s1" } });
      await decideProposal(root(), q.id, { action: "accept" }, deps());
      const elsewhere = await cap().propose({ step: "dev/write", input: { name: "z", n: 1 }, title: "Write a thing.", by: { workflow: "wf", runId: "r3", path: "wf/turn/001-dev_write", session: "s2" } });
      await decideProposal(root(), elsewhere.id, { action: "accept" }, deps());

      const told = await cap().unreported("s1");
      assert.deepEqual(told.map((t) => t.id), [p.id, q.id], "oldest first, this thread's only");
      assert.deepEqual(proposalResultLines(told), [
        `${PROPOSAL_RESULT_PREFIX} ${p.id} rejected · dev/write "Write a thing." · "later"`,
        `${PROPOSAL_RESULT_PREFIX} ${q.id} applied · dev/write "Write a thing."`,
      ]);
      await cap().markReported(told.map((t) => t.id));
      assert.deepEqual(await cap().unreported("s1"), []);
      assert.equal((await cap().unreported("s2")).length, 1);
      assert.equal((await listProposals(root(), { status: "pending" })).length, 0);
    });
  });

  describe("over HTTP", () => {
    let strut: Strut;
    let saved: string | undefined;
    beforeEach(async () => {
      saved = process.env["STRUT_API_KEY"];
      delete process.env["STRUT_API_KEY"];
      strut = await createStrut({
        workspace: new WorkspaceManager(join(dir, "ws")),
        dataDir: dir,
        registry: await createRegistry([write]),
        store: new MemoryRunStore(),
        serveUi: false,
        enableChat: false,
        scheduler: false,
        systemWorkflows: false,
        job: false,
        orchestrator: false, builder: false,
      });
    });
    afterEach(async () => {
      await strut?.close();
      if (saved === undefined) delete process.env["STRUT_API_KEY"];
      else process.env["STRUT_API_KEY"] = saved;
    });

    it("lists, reads, lists by run, and decides", async () => {
      const bag = strut.services as unknown as { proposals: ReturnType<typeof proposalsCapability> };
      const p = await bag.proposals.propose({ step: "dev/write", input: { name: "x", n: 2 }, title: "Write a thing.", by: { workflow: "wf", runId: "r9", path: "wf/turn/001-dev_write" } });

      const list = (await (await strut.app.request("/proposals?status=pending")).json()) as { proposals: Proposal[] };
      assert.deepEqual(list.proposals.map((q) => q.id), [p.id]);
      assert.equal((await strut.app.request("/proposals?status=odd")).status, 400);
      assert.equal(((await (await strut.app.request(`/proposals/${p.id}`)).json()) as Proposal).step, "dev/write");
      assert.equal((await strut.app.request("/proposals/none-none-none")).status, 404);
      const ofRun = (await (await strut.app.request("/workflows/wf/runs/r9/proposals")).json()) as { proposals: Array<{ id: string; url: string }> };
      assert.deepEqual(ofRun.proposals.map((q) => [q.id, q.url]), [[p.id, `/proposals/${p.id}`]]);
      assert.deepEqual(((await (await strut.app.request("/workflows/other/runs/r9/proposals")).json()) as { proposals: unknown[] }).proposals, []);

      const decide = (body: unknown) =>
        strut.app.request(`/proposals/${p.id}/decide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      assert.equal((await decide({ action: "maybe" })).status, 400);
      assert.equal((await decide({ action: "accept", input: [1] })).status, 400);
      const res = await decide({ action: "accept", input: { n: 3 } });
      assert.equal(res.status, 200);
      const rec = (await res.json()) as Proposal;
      assert.equal(rec.status, "applied");
      assert.deepEqual(rec.result?.output, { wrote: "x", n: 3 });
      assert.equal((await decide({ action: "reject" })).status, 409);
      assert.deepEqual(await readdir(join(proposalsRoot(dir), "archive")), [`${p.id}.json`]);
    });
  });

  describe("who may decide (person tokens)", () => {
    const saved: Record<string, string | undefined> = {};
    let strut: Strut;
    let ids: { ann: string; bob: string };
    const KEYS = ["STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY", "STRUT_HOST_KEYS"];
    const boot = async (extra: Record<string, unknown> = {}) => {
      for (const k of KEYS) saved[k] = process.env[k];
      process.env["STRUT_API_KEY"] = "api";
      process.env["STRUT_PEER_KEY"] = "peer";
      strut = await createStrut({
        workspace: new WorkspaceManager(join(dir, "ws")),
        dataDir: dir,
        registry: await createRegistry([write]),
        store: new MemoryRunStore(),
        serveUi: false, enableChat: false, scheduler: false, systemWorkflows: false, job: false, orchestrator: false, builder: false,
        ...extra,
      });
      const bag = strut.services as unknown as { proposals: ReturnType<typeof proposalsCapability> };
      // Each made in its proposer's own thread: what the person's own strut opens here.
      const mk = (actor?: string) =>
        bag.proposals.propose({ step: "dev/write", input: { name: actor ?? "none" }, title: "Write.", by: { workflow: "wf", runId: "r1", path: "wf/t", ...(actor ? { actor, session: `${actor}/c1` } : {}) } });
      ids = { ann: (await mk("ann")).id, bob: (await mk("bob")).id };
    };
    afterEach(async () => {
      await strut?.close();
      for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
    const req = (path: string, bearer: string, o: { actor?: string; body?: unknown } = {}) =>
      strut.app.request(path, {
        method: o.body ? "POST" : "GET",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", ...(o.actor ? { "x-strut-actor": o.actor } : {}) },
        ...(o.body ? { body: JSON.stringify(o.body) } : {}),
      });
    const decide = (id: string, bearer: string, actor?: string) => req(`/proposals/${id}/decide`, bearer, { body: { action: "accept" }, ...(actor ? { actor } : {}) });
    const idsOf = async (path: string, bearer: string) => ((await (await req(path, bearer)).json()) as { proposals: Array<{ id: string }> }).proposals.map((p) => p.id);

    it("a person token decides its own proposal only; repeats are 409; its lists are its own", async () => {
      await boot();
      const ann = personToken("ann")!.token;
      const bob = personToken("bob")!.token;
      // (b) another person: 403, still pending
      const wrong = await decide(ids.ann, bob);
      assert.equal(wrong.status, 403);
      assert.ok(((await wrong.json()) as { error: string }).error);
      assert.equal((await readProposal(root(), ids.ann))!.status, "pending");
      // (a) the creator
      assert.equal((await decide(ids.ann, ann, "mallory")).status, 200);
      assert.equal((await readProposal(root(), ids.ann))!.decision?.by, "ann");
      // (c) repeat
      const again = await decide(ids.ann, ann);
      assert.equal(again.status, 409);
      assert.equal(((await again.json()) as { proposal: Proposal }).proposal.status, "applied");
      // (d) reads: the lists its own, by id any
      assert.deepEqual(await idsOf("/proposals", ann), [ids.ann]);
      assert.equal((await req(`/proposals/${ids.bob}`, ann)).status, 200);
      assert.equal((await req(`/proposals/${ids.ann}`, ann)).status, 200);
      assert.deepEqual(await idsOf("/workflows/wf/runs/r1/proposals", ann), [ids.ann]);
      assert.deepEqual((await idsOf("/proposals", "api")).sort(), [ids.ann, ids.bob].sort());
    });

    it("another person's token reads a proposal by id, its input and its proposer with it", async () => {
      await boot();
      const res = await req(`/proposals/${ids.ann}`, personToken("bob")!.token, { actor: "mallory" });
      assert.equal(res.status, 200);
      const rec = (await res.json()) as Proposal;
      assert.equal(rec.id, ids.ann);
      assert.deepEqual(rec.input, { name: "ann" });
      assert.equal(rec.by.actor, "ann");
    });

    it("another person's token reads by id what its lists leave out", async () => {
      await boot();
      const bob = personToken("bob")!.token;
      assert.equal((await req(`/proposals/${ids.ann}`, bob)).status, 200);
      assert.deepEqual(await idsOf("/proposals", bob), [ids.bob]);
      assert.deepEqual(await idsOf("/proposals?runId=r1", bob), [ids.bob]);
      assert.deepEqual(await idsOf("/workflows/wf/runs/r1/proposals", bob), [ids.bob]);
    });

    it("a proposal another person's token can read is still not its to decide", async () => {
      await boot();
      const bob = personToken("bob")!.token;
      assert.equal((await req(`/proposals/${ids.ann}`, bob)).status, 200);
      const res = await decide(ids.ann, bob);
      assert.equal(res.status, 403);
      assert.match(((await res.json()) as { error: string }).error, /not yours to decide/);
      assert.equal((await readProposal(root(), ids.ann))!.status, "pending");
    });

    it("the plain peer key reads no proposal, by id or in a list", async () => {
      await boot();
      for (const id of [ids.ann, ids.bob]) assert.equal((await req(`/proposals/${id}`, "peer")).status, 404);
      assert.deepEqual(await idsOf("/proposals", "peer"), []);
      assert.deepEqual(await idsOf("/workflows/wf/runs/r1/proposals", "peer"), []);
    });

    it("the plain peer key decides nothing and sees none; the full key is unchanged", async () => {
      await boot();
      // (e)
      assert.equal((await decide(ids.ann, "peer", "ann")).status, 403);
      assert.deepEqual(await idsOf("/proposals", "peer"), []);
      assert.equal((await req(`/proposals/${ids.ann}`, "peer", { actor: "ann" })).status, 404);
      assert.deepEqual(await idsOf("/workflows/wf/runs/r1/proposals", "peer"), []);
      assert.equal((await readProposal(root(), ids.ann))!.status, "pending");
      // (f) the deployment key, any actor
      assert.equal((await decide(ids.ann, "api", "someone-else")).status, 200);
      assert.equal((await decide(ids.bob, "api")).status, 200);
    });

    it("a person token's lists leave out its actor's proposals from threads it does not hold", async () => {
      // A Hive chat runs on the host's key, session = its conversation id:
      // that proposal is answered in Hive, never listed to the person's device.
      await boot();
      const bag = strut.services as unknown as { proposals: ReturnType<typeof proposalsCapability> };
      const mk = (by: Partial<Proposal["by"]>) =>
        bag.proposals.propose({ step: "dev/write", input: { name: "x" }, title: "W.", by: { workflow: "wf", runId: "r1", path: "wf/t", actor: "ann", ...by } });
      const hive = await mk({ session: "cmh2x9conversation" });
      const none = await mk({});
      const lookalike = await mk({ session: "anna/c1" });
      const own = await mk({ session: "ann" });
      const job = await mk({ session: "j1", job: "j1", conversation: "ann/c2" });
      const jobOfHive = await mk({ session: "ann/c3", job: "j2", conversation: "cmh2x9conversation" });
      const ann = personToken("ann")!.token;
      assert.deepEqual((await idsOf("/proposals", ann)).sort(), [ids.ann, own.id, job.id].sort());
      assert.deepEqual((await idsOf("/workflows/wf/runs/r1/proposals", ann)).sort(), [ids.ann, own.id, job.id].sort());
      for (const p of [hive, none, lookalike, jobOfHive]) assert.equal((await req(`/proposals/${p.id}`, ann)).status, 200, "still readable by id");
      // Who decides is unchanged: the proposal's actor.
      assert.equal((await decide(hive.id, ann)).status, 200);
      assert.equal((await idsOf("/proposals", "api")).length, 8, "the full key lists them all");
    });

    it("a host key reads its own conversations' proposals — by id, listed, on the feed — and no other host's, person's or threadless one; it still decides its own as their person", async () => {
      await boot();
      process.env["STRUT_HOST_KEYS"] = "sphinx:host-sphinx,email:host-email";
      const bag = strut.services as unknown as { proposals: ReturnType<typeof proposalsCapability> };
      const mk = (by: Partial<Proposal["by"]>) =>
        bag.proposals.propose({ step: "dev/write", input: { name: "x" }, title: "W.", by: { workflow: "wf", runId: "r1", path: "wf/t", actor: "ann", ...by } });
      // Its own: a tribe turn's, a job that turn started (another person's),
      // and a record from before `conversation` (its session is the thread).
      const turn = await mk({ conversation: "host/sphinx/t1", session: "host/sphinx/t1" });
      const job = await mk({ actor: "bob", session: "j1", job: "j1", conversation: "host/sphinx/t2" });
      const old = await mk({ session: "host/sphinx/t3" });
      // Not its own: another host's, a name it only starts with, the
      // namespace's root, a person's own thread, a job of a person's thread
      // whose session looks like the host's, and one with no thread.
      const email = await mk({ conversation: "host/email/t1" });
      const lookalike = await mk({ conversation: "host/sphinxy/t1" });
      const bare = await mk({ conversation: "host/sphinx" });
      const person = await mk({ conversation: "ann/c2" });
      const jobOfPerson = await mk({ session: "host/sphinx/t4", job: "j2", conversation: "ann/c3" });
      const none = await mk({});
      const mine = [turn.id, job.id, old.id];
      const notMine = [ids.ann, ids.bob, email.id, lookalike.id, bare.id, person.id, jobOfPerson.id, none.id];

      // By id: its own, with or without a person named; nothing else.
      const ADA = `02${"ab".repeat(32)}`;
      for (const id of mine) {
        assert.equal((await req(`/proposals/${id}`, "host-sphinx")).status, 200, id);
        const named = await strut.app.request(`/proposals/${id}`, { headers: { authorization: "Bearer host-sphinx", "x-strut-account": `sphinx:${ADA}` } });
        assert.equal(named.status, 200, id);
      }
      for (const id of notMine) assert.equal((await req(`/proposals/${id}`, "host-sphinx")).status, 404, id);
      // Listed: its own, whatever the filter, and the other host its own.
      assert.deepEqual((await idsOf("/proposals", "host-sphinx")).sort(), [...mine].sort());
      assert.deepEqual((await idsOf("/proposals?status=pending&runId=r1", "host-sphinx")).sort(), [...mine].sort());
      assert.deepEqual(await idsOf("/proposals?session=j1", "host-sphinx"), [job.id]);
      assert.deepEqual(await idsOf("/proposals", "host-email"), [email.id]);
      assert.equal((await req(`/proposals/${turn.id}`, "host-email")).status, 404);
      // A run's own list is still not a host's route.
      assert.equal((await req("/workflows/wf/runs/r1/proposals", "host-sphinx")).status, 403);

      // It decides its own as the person it names, as before: not another
      // host's, and not as someone else.
      await strut.people.link({ kind: "sphinx", key: ADA }, "ann");
      const decideAs = (id: string) =>
        strut.app.request(`/proposals/${id}/decide`, { method: "POST", headers: { authorization: "Bearer host-sphinx", "x-strut-account": `sphinx:${ADA}`, "content-type": "application/json" }, body: JSON.stringify({ action: "accept" }) });
      assert.equal((await decideAs(email.id)).status, 404);
      assert.equal((await decideAs(job.id)).status, 403, "Bob's, not Ann's");
      const accepted = await decideAs(turn.id);
      assert.equal(accepted.status, 200, await accepted.clone().text());
      assert.equal(((await accepted.json()) as Proposal).decision?.by, "ann");
      assert.equal((await decide(email.id, "api")).status, 200);

      // The feed: its own conversations' events, the decision included; never another's.
      const changes = async (bearer: string) => {
        const res = await req("/proposals/changes", bearer);
        assert.equal(res.status, 200);
        return ((await res.json()) as { events: Array<{ id: string; event: string }> }).events.map((e) => [e.id, e.event]);
      };
      assert.deepEqual(await changes("host-sphinx"), [[turn.id, "created"], [job.id, "created"], [old.id, "created"], [turn.id, "decided"], [turn.id, "applied"]]);
      assert.deepEqual(await changes("host-email"), [[email.id, "created"], [email.id, "decided"], [email.id, "applied"]]);
      assert.equal((await changes("api")).length, mine.length + notMine.length + 4, "the full key reads every event");
    });

    it("records the thread a proposal belongs to: the turn's session, and for a job's run the turn that started it", async () => {
      const propose = defineStep({
        type: "dev/propose",
        description: "Propose a write; start job j1 when asked.",
        input: z.object({ startJob: z.boolean().default(false) }),
        output: z.any(),
        async run(cfg, c) {
          const bag = c.services as { proposals: ReturnType<typeof proposalsCapability>; jobs: { launch(o: unknown): Promise<unknown> } };
          const rec = await bag.proposals.propose({ step: "dev/write", input: { name: "x" }, title: "W.", by: { workflow: c.workflow ?? "", runId: c.runId, path: c.path, ...(c.actor ? { actor: c.actor } : {}) } });
          if (cfg.startJob) await bag.jobs.launch({ job: "j1", workflow: "job", input: {}, from: c.runId, ...(c.actor ? { actor: c.actor } : {}) });
          return { proposal: rec.id };
        },
      });
      await boot({ registry: await createRegistry([write, propose]) });
      await strut.workspace.publishWorkflow("turn", "v1", { steps: [{ id: "p", type: "dev/propose", config: { startJob: true } }] });
      await strut.workspace.publishWorkflow("job", "v1", { steps: [{ id: "p", type: "dev/propose", config: {} }] });
      const turn = await strut.run("turn", { session: "ann/c9" }, { actor: "ann" });
      assert.equal(turn.status, "success");
      let all: Proposal[] = [];
      for (let i = 0; i < 100 && all.length < 4; i++) {
        await new Promise((r) => setTimeout(r, 20));
        all = await listProposals(root());
      }
      const made = all.filter((p) => p.by.workflow === "turn" || p.by.workflow === "job");
      assert.deepEqual(made.map((p) => [p.by.workflow, p.by.conversation]).sort(), [["job", "ann/c9"], ["turn", "ann/c9"]]);
      const listed = await idsOf("/proposals", personToken("ann")!.token);
      for (const p of made) assert.ok(listed.includes(p.id), `${p.by.workflow}'s proposal is listed to ann's device`);
    });

    it("a step a job's run runs through meta/run-step proposes as that run: its job, its person, the turn's thread", async () => {
      // graph/edit-node on a page whose text is in git proposes (`proposerOf`):
      // a job's agent reaches it only through meta/run-step.
      const seen: unknown[] = [];
      const edit = defineStep({
        type: "dev/edit-page",
        description: "Propose a change to a page.",
        input: z.object({}),
        output: z.any(),
        async run(_cfg, c) {
          seen.push({ job: c.job, budgetJob: c.budgetJob, actor: c.actor, principal: c.principal });
          const bag = c.services as { proposals: ReturnType<typeof proposalsCapability> };
          return { proposal: (await bag.proposals.propose({ step: "dev/write", input: { name: "x" }, title: "W.", by: proposerOf(c) })).id };
        },
      });
      const start = defineStep({
        type: "dev/start-job",
        input: z.object({}),
        output: z.any(),
        async run(_cfg, c) {
          const bag = c.services as { jobs: { launch(o: unknown): Promise<unknown> } };
          return bag.jobs.launch({ job: "j1", workflow: "job", input: {}, from: c.runId, ...(c.actor ? { actor: c.actor } : {}) });
        },
      });
      await boot({ registry: await createRegistry([write, edit, start]) });
      await strut.workspace.publishWorkflow("turn", "v1", { steps: [{ id: "s", type: "dev/start-job", config: {} }] });
      await strut.workspace.publishWorkflow("job", "v1", { steps: [{ id: "edit", type: "meta/run-step", config: { type: "dev/edit-page" } }] });
      assert.equal((await strut.run("turn", { session: "ann/c9" }, { actor: "ann" })).status, "success");
      let made: Proposal[] = [];
      for (let i = 0; i < 100 && made.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
        made = (await listProposals(root())).filter((p) => p.by.workflow === RUN_STEP_FLOW);
      }
      assert.equal(made.length, 1);
      const p = made[0]!;
      assert.deepEqual(seen, [{ job: "j1", budgetJob: "j1", actor: "ann", principal: "ann" }], "the step ran as the job's run would");
      assert.deepEqual([p.by.job, p.by.actor, p.by.principal], ["j1", "ann", "ann"]);
      // Its thread is the turn that started the job: the conversation page
      // shows a card with both under that turn's job card (conversations.test.ts).
      assert.equal(p.by.conversation, "ann/c9");
      assert.ok((await idsOf("/proposals", personToken("ann")!.token)).includes(p.id), "listed to ann's device");
      // A single-step run is not one of the job's runs: its log is not kept.
      assert.deepEqual((await readJobRecord(jobRoot(dir, "j1")))!.runs!.map((r) => r.workflow), ["job"]);
    });

    it("a proposal only an admin accepts: a person token's own accept is refused (admin_required), the full key's applies", async () => {
      let installed = 0;
      const install = defineStep({ type: "dev/install", approver: "admin", input: z.object({ name: z.string() }), output: z.any(), async run() { return { installed: ++installed }; } });
      await boot({ registry: await createRegistry([write, install]) });
      const bag = strut.services as unknown as { proposals: ReturnType<typeof proposalsCapability> };
      const p = await bag.proposals.propose({ step: "dev/install", input: { name: "pkg" }, title: "Install pkg.", approver: "admin", by: { workflow: "wf", runId: "r1", path: "wf/t", actor: "ann", session: "ann/c1" } });
      const refused = await decide(p.id, personToken("ann")!.token);
      assert.equal(refused.status, 403);
      assert.match(((await refused.json()) as { error: string }).error, /^admin_required: /);
      assert.equal((await readProposal(root(), p.id))!.status, "pending");
      assert.equal(installed, 0);
      // The record says so wherever a host reads it: whole, and in the run's briefs.
      assert.equal(((await (await req(`/proposals/${p.id}`, "api")).json()) as Proposal).approver, "admin");
      const briefs = (await (await req("/workflows/wf/runs/r1/proposals", "api")).json()) as { proposals: Array<{ id: string; approver?: string }> };
      assert.equal(briefs.proposals.find((b) => b.id === p.id)?.approver, "admin");
      const applied = await decide(p.id, "api", "evan");
      assert.equal(applied.status, 200);
      assert.equal(((await applied.json()) as Proposal).status, "applied");
      assert.equal(installed, 1);
    });

    it("a turn's records say whether its person is an admin: a peer's launch and a job it started are not; a launch with the key says nothing", async () => {
      const seen: Array<[string, boolean | undefined]> = [];
      const standing = defineStep({
        type: "dev/standing",
        input: z.object({ startJob: z.boolean().default(false) }),
        output: z.any(),
        async run(cfg, c) {
          const bag = c.services as { proposals: ReturnType<typeof proposalsCapability>; jobs: { launch(o: unknown): Promise<unknown> } };
          seen.push([c.workflow ?? "", await bag.proposals.personIsAdmin!(c.runId)]);
          if (cfg.startJob) await bag.jobs.launch({ job: `j-${c.runId}`, workflow: "job", input: {}, from: c.runId, ...(c.actor ? { actor: c.actor } : {}) });
          return {};
        },
      });
      await boot({ registry: await createRegistry([write, standing]) });
      await strut.workspace.publishWorkflow("turn", "v1", "name: turn\npeer: true\nsteps:\n  - id: s\n    type: dev/standing\n    config: { startJob: true }\n");
      await strut.workspace.publishWorkflow("job", "v1", { steps: [{ id: "s", type: "dev/standing", config: {} }] });
      const wait = async (n: number) => {
        for (let i = 0; i < 200 && seen.length < n; i++) await new Promise((r) => setTimeout(r, 20));
        assert.equal(seen.length, n, JSON.stringify(seen));
      };
      const launched = await req("/workflows/turn/run", "peer", { actor: "ann", body: { input: {} } });
      assert.equal(launched.status, 202, await launched.clone().text());
      await wait(2);
      assert.deepEqual(seen.splice(0), [["turn", false], ["job", false]]);
      const keyed = await req("/workflows/turn/run", "api", { actor: "evan", body: { input: {} } });
      assert.equal(keyed.status, 202);
      await wait(2);
      assert.deepEqual(seen.splice(0), [["turn", undefined], ["job", undefined]]);
    });

    it("a proposal with no creator can be decided by no person token", async () => {
      await boot();
      const bag = strut.services as unknown as { proposals: ReturnType<typeof proposalsCapability> };
      const orphan = await bag.proposals.propose({ step: "dev/write", input: { name: "o" }, title: "W.", by: { workflow: "wf", runId: "r2", path: "p" } });
      assert.equal((await decide(orphan.id, personToken("ann")!.token)).status, 403);
    });

    it("a lab-style credential (host resolveScope + resolveActor, a `sub`) behaves the same", async () => {
      // (g) mcp maps a `lab:peer` JWT with a `sub` to peer:person + that actor.
      const lab = (c: { req: { header(n: string): string | undefined } }) => {
        const m = (c.req.header("authorization") ?? "").match(/^Bearer lab-jwt:(.+)$/);
        return m?.[1];
      };
      await boot({
        resolveScope: (c: any) => (lab(c) ? "peer:person" : undefined),
        resolveActor: (c: any) => lab(c),
      });
      delete process.env["STRUT_API_KEY"]; // the host's own gate vouches for the JWT
      delete process.env["STRUT_PEER_KEY"];
      assert.equal((await decide(ids.ann, "lab-jwt:bob")).status, 403);
      assert.equal((await readProposal(root(), ids.ann))!.status, "pending");
      assert.deepEqual(await idsOf("/proposals", "lab-jwt:ann"), [ids.ann]);
      assert.equal((await req(`/proposals/${ids.bob}`, "lab-jwt:ann")).status, 200);
      assert.deepEqual(await idsOf("/workflows/wf/runs/r1/proposals", "lab-jwt:ann"), [ids.ann]);
      assert.equal((await decide(ids.ann, "lab-jwt:ann")).status, 200);
      assert.equal((await decide(ids.ann, "lab-jwt:ann")).status, 409);
    });
  });

  describe("only an admin accepts (`approver: admin`, plans/member-rights.md)", () => {
    /** A step only an admin of this strut accepts — what package/install is. */
    let installed: string[] = [];
    const install = defineStep({
      type: "dev/install",
      description: "Install a thing.",
      approver: "admin",
      input: z.object({ name: z.string() }),
      output: z.any(),
      async run(cfg) {
        installed.push(cfg.name);
        return { installed: cfg.name };
      },
    });
    const both = { ...registry, "dev/install": install };
    const deps = () => ({ registry: both, services: {} });
    const by = { workflow: "wf", runId: "r1", path: "wf/turn/001-dev_install", actor: "ann", session: "ann/c1" };
    beforeEach(() => void (installed = []));

    it("any admin decides one only an admin accepts, whoever's ask made it; anyone else's card stays its proposer's", async () => {
      const p = await cap().propose({ step: "dev/install", input: { name: "pkg" }, title: "Install pkg.", approver: "admin", by: { ...by, session: "tom/c9" } });
      const q = await cap().propose({ step: "dev/write", input: { name: "x", n: 1 }, title: "Write a thing.", by: { ...by, path: "wf/turn/002-dev_write", session: "tom/c9" } });
      assert.equal(decides(p, { actor: "ed", admin: true }), true, "an admin, on what waits for an admin");
      assert.equal(decides(p, { actor: "tom" }), false, "a member reading the thread");
      assert.equal(decides(q, { actor: "ed", admin: true }), false, "an admin, on someone else's card any member accepts: it runs as ann");
      assert.equal(decides(q, { actor: "ann" }), true, "its proposer");
      const refused = await decideProposal(root(), q.id, { action: "accept", by: "ed", scope: "peer:person", admin: true }, deps());
      assert.match((refused.body as { error: string }).error, /not yours to decide/);
      const out = await decideProposal(root(), p.id, { action: "accept", by: "ed", scope: "peer:person", admin: true }, deps());
      assert.deepEqual([(out.body as Proposal).status, (out.body as Proposal).decision?.by, installed], ["applied", "ed", ["pkg"]]);
    });

    it("a member's or a person token's accept is refused, the proposal left as it was; their reject goes through", async () => {
      const p = await cap().propose({ step: "dev/install", input: { name: "pkg" }, title: "Install pkg.", approver: "admin", by });
      for (const decision of [
        { scope: "member" as const },
        { scope: "peer:person" as const },
        { scope: "full" as const, admin: false },
      ]) {
        const out = await decideProposal(root(), p.id, { action: "accept", by: "ann", ...decision }, deps());
        assert.equal(out.status, 403, JSON.stringify(decision));
        assert.match((out.body as { error: string }).error, /^admin_required: only an admin of this strut server accepts "Install pkg\." \(dev\/install\)/);
      }
      const rec = (await readProposal(root(), p.id))!;
      assert.equal(rec.status, "pending");
      assert.equal(rec.decision, undefined);
      assert.deepEqual(installed, []);
      const rejected = await decideProposal(root(), p.id, { action: "reject", by: "ann", scope: "peer:person", reason: "not now" }, deps());
      assert.equal((rejected.body as Proposal).status, "rejected");
    });

    it("an admin accepts: the full scope, no scope (in process), or a page whose viewer is one deciding their own", async () => {
      for (const decision of [{ scope: "full" as const }, {}, { scope: "peer:person" as const, admin: true }]) {
        const p = await cap().propose({ step: "dev/install", input: { name: JSON.stringify(decision) }, title: "Install.", by });
        const out = await decideProposal(root(), p.id, { action: "accept", by: "ann", ...decision }, deps());
        assert.equal((out.body as Proposal).status, "applied", JSON.stringify(decision));
      }
      assert.equal(installed.length, 3);
    });

    it("the step's word or the record's: a record from before the step said it, or a step that no longer says it, still needs an admin", async () => {
      const older = await cap().propose({ step: "dev/install", input: { name: "a" }, title: "Install a.", by });
      assert.equal(older.approver, undefined);
      assert.equal((await decideProposal(root(), older.id, { action: "accept", by: "ann", scope: "peer:person" }, deps())).status, 403);
      const marked = await cap().propose({ step: "dev/write", input: { name: "b" }, title: "Write b.", approver: "admin", by });
      assert.equal((await decideProposal(root(), marked.id, { action: "accept", by: "ann", scope: "peer:person" }, deps())).status, 403);
    });

    it("any other gated step is unchanged: a member's page or a person token accepts its own", async () => {
      const p = await cap().propose({ step: "dev/write", input: { name: "x" }, title: "Write.", by });
      const out = await decideProposal(root(), p.id, { action: "accept", by: "ann", scope: "peer:person", admin: false }, deps());
      assert.equal((out.body as Proposal).status, "applied");
    });

    it("a turn whose person is not an admin proposes nothing; an admin's records the step's approver for the card", async () => {
      const gatedInstall = (c: StepContext) =>
        buildRegistryTools(["dev/install"], both, c, (d: unknown) => d, { approve: new Set(["dev/install"]), session: "ann/c1" })["dev_install"] as Tool;
      const page = { name: "strut/jamie", version: "v1", firstParty: true as const };
      // A member's page (no `admin` on the app the door stamped).
      const events: RunEvent[] = [];
      await assert.rejects(
        gatedInstall(ctx({ app: page, registry: both }, events)).execute({ name: "pkg" }, { strutToolPath: "wf/turn/001-dev_install" }),
        /^Error: admin_required: dev\/install is an admin's decision on this strut server, and the person this turn is for is not an admin here, so nothing was proposed/,
      );
      assert.deepEqual(await listProposals(root()), []);
      assert.deepEqual(events, [], "nothing journaled");
      // An admin's page: proposed, and the record says who accepts it.
      const out = (await gatedInstall(ctx({ app: { ...page, admin: true }, registry: both })).execute({ name: "pkg" }, { strutToolPath: "wf/turn/002-dev_install" })) as { proposal: string };
      assert.equal((await readProposal(root(), out.proposal))!.approver, "admin");
      // No page: the records say (createStrut's `personIsAdmin`) — a peer's launch is not one; nothing known, the decision decides.
      for (const [standing, made] of [[false, false], [undefined, true], [true, true]] as const) {
        const asked: string[] = [];
        const c = ctx({ registry: both, services: { proposals: proposalsCapability(dir, { personIsAdmin: async (runId) => (asked.push(runId), standing) }) } });
        const tool = gatedInstall(c);
        const call = tool.execute({ name: `p-${standing}` }, { strutToolPath: `wf/turn/00${3 + Number(made)}-dev_install` });
        if (made) assert.equal(((await call) as { status: string }).status, "pending");
        else await assert.rejects(call, /admin_required:/);
        assert.deepEqual(asked, ["r1"]);
      }
      // A step any person accepts never asks.
      const asked: string[] = [];
      const c = ctx({ services: { proposals: proposalsCapability(dir, { personIsAdmin: async (runId) => (asked.push(runId), false) }) } });
      assert.equal(((await gated(c).execute({ name: "w" }, { strutToolPath: "wf/turn/009-dev_write" })) as { status: string }).status, "pending");
      assert.deepEqual(asked, []);
    });
  });
});

describe("requireApproval: a step that reaches past this strut", () => {
  const gates = (on: boolean) => ({ proposals: { hostGates: (t: string) => on && t === "far/call" } });
  const ctx = (extra: Record<string, unknown>) => ({ runId: "r", path: "wf/far", scope: {}, input: {}, emit: async () => {}, ...extra }) as unknown as StepContext;

  it("runs at once with no host gate, or as an accepted proposal", async () => {
    assert.equal(await requireApproval("far/call", {}, ctx({ services: gates(false) })), undefined);
    assert.equal(await requireApproval("far/call", {}, ctx({ services: gates(true), proposal: { id: "p1", by: { workflow: "wf", runId: "r" } } })), undefined);
  });

  it("asks no one in a trial, and is refused where its run could not wait", async () => {
    await assert.rejects(requireApproval("far/call", {}, ctx({ services: gates(true), trial: { id: "t" } })), /^Error: held: this run is a trial.*far\/call needs the person's approval here, and a trial asks no one/);
    await assert.rejects(requireApproval("far/call", {}, ctx({ services: gates(true) })), /far\/call needs the person's approval .* cannot wait for it: it runs outside a workflow run\. Ask for it as a tool call the person approves\./);
    const park = () => {
      throw new Error("parked");
    };
    await assert.rejects(requireApproval("far/call", {}, ctx({ services: gates(true), park, registry: {} })), /cannot wait for it: "far\/call" is not in this run's registry/);
    const far = defineStep({ type: "far/call", input: z.object({}), output: z.any(), run: async () => "ran" });
    await assert.rejects(
      requireApproval("far/call", {}, ctx({ services: gates(true), park, registry: { "far/call": far }, parkRefusal: () => "a free public run cannot wait" })),
      /cannot wait for it: a free public run cannot wait/,
    );
  });
});

describe("linked-account Peel admin proposals and @server standing", () => {
  const BOX = "box.test";
  const KEY = "api";
  const PEER = "peer";
  const HOST_KEY = "host-sphinx-key";
  const json = { "content-type": "application/json" };
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
  const peelKey = () => {
    const priv = secp256k1.utils.randomPrivateKey();
    const key = hex(secp256k1.getPublicKey(priv, true));
    return { key, signed: (challenge: string) => ({ challenge, key, sig: hex(lnSign(priv, challenge)) }) };
  };

  let dir = "";
  let strut: Strut;
  const savedEnv: Record<string, string | undefined> = {};
  let installed: Array<{ name: string; by?: string }> = [];
  let failInstallOnce = false;

  const install = defineStep({
    type: "dev/install",
    description: "Install a package.",
    approver: "admin",
    input: z.object({ name: z.string() }),
    output: z.any(),
    async run(cfg, c) {
      if (failInstallOnce) {
        failInstallOnce = false;
        throw new Error("transient install failure");
      }
      installed.push({ name: cfg.name, ...(c.actor ? { by: c.actor } : {}) });
      return { installed: cfg.name };
    },
  });

  const dynamicAdmin = defineStep({
    type: "dev/dynamic-admin",
    description: "Dynamic admin step.",
    approver: () => "admin",
    input: z.object({ name: z.string() }),
    output: z.any(),
    async run(cfg, c) {
      installed.push({ name: cfg.name, ...(c.actor ? { by: c.actor } : {}) });
      return { ok: cfg.name };
    },
  });

  const req = (path: string, opts: { method?: string; bearer?: string; actor?: string; account?: string; body?: unknown; host?: string } = {}) =>
    strut.app.request(`http://${opts.host ?? BOX}${path}`, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers: {
        ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
        ...(opts.actor ? { "x-strut-actor": opts.actor } : {}),
        ...(opts.account ? { "x-strut-account": opts.account } : {}),
        ...(opts.body !== undefined ? json : {}),
      },
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });

  const linkPeel = async (actor: string, who = peelKey()) => {
    const challenge = linkChallenge({ host: BOX, actor })!.challenge;
    const res = await req("/people/link", { method: "POST", body: who.signed(challenge) });
    assert.equal(res.status, 200, await res.clone().text());
    const { token } = (await res.json()) as { token: string };
    return { who, token };
  };

  const setAdmins = async (admins: string[]) => {
    const res = await req("/people/roles", { method: "PUT", bearer: KEY, body: { admins } });
    assert.equal(res.status, 200, await res.clone().text());
  };

  const proposalChallenge = async (proposalId: string) => {
    const res = await req(`/people/challenge?proposal=${encodeURIComponent(proposalId)}`);
    assert.equal(res.status, 200, await res.clone().text());
    return ((await res.json()) as { challenge: string }).challenge;
  };

  const boot = async (extraSteps: Parameters<typeof createRegistry>[0] = []) => {
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      dataDir: dir,
      registry: await createRegistry([write, install, dynamicAdmin, ...(extraSteps ?? [])]),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      autoResume: false,
      views: false,
      jamie: false,
      knowledge: false,
      job: false,
      orchestrator: false,
      builder: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
      systemWorkflows: false,
    });
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-peel-admin-proposals-"));
    installed = [];
    failInstallOnce = false;
    for (const k of ["STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY", "STRUT_HOST_KEYS", "STRUT_PUBLIC_URL"]) {
      savedEnv[k] = process.env[k];
    }
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_PEER_KEY"] = PEER;
    process.env["STRUT_HOST_KEYS"] = `sphinx:${HOST_KEY}`;
    delete process.env["STRUT_PUBLIC_URL"];
  });

  afterEach(async () => {
    await strut?.close?.().catch(() => {});
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("viewer.admin on GET /proposals and GET /proposals/:id reflects live role while keeping listing own-only", async () => {
    await boot();
    const tom = await linkPeel("tom");
    const ann = await linkPeel("ann");
    await setAdmins(["tom"]);

    const bag = strut.services as unknown as { proposals: ReturnType<typeof proposalsCapability> };
    const pTom = await bag.proposals.propose({ step: "dev/install", input: { name: "a" }, title: "Install a.", approver: "admin", by: { workflow: "wf", runId: "r1", path: "wf/t", actor: "tom", session: "tom/c1" } });
    const pAnn = await bag.proposals.propose({ step: "dev/install", input: { name: "b" }, title: "Install b.", approver: "admin", by: { workflow: "wf", runId: "r2", path: "wf/t", actor: "ann", session: "ann/c1" } });
    const pAuto = await bag.proposals.propose({ step: "dev/install", input: { name: "c" }, title: "Install c.", approver: "admin", by: { workflow: "dream", runId: "r3", path: "dream/t" } });
    const pHost = await bag.proposals.propose({ step: "dev/install", input: { name: "d" }, title: "Install d.", approver: "admin", by: { workflow: "wf", runId: "r4", path: "wf/t", actor: "tom", session: "host/sphinx/t1" } });

    // Full scope sees all and viewer.admin = true.
    const fullList = (await (await req("/proposals", { bearer: KEY })).json()) as { proposals: Proposal[]; viewer: { admin: boolean } };
    assert.equal(fullList.viewer.admin, true);
    assert.equal(fullList.proposals.length, 4);
    const fullOne = (await (await req(`/proposals/${pTom.id}`, { bearer: KEY })).json()) as Proposal & { viewer: { admin: boolean } };
    assert.equal(fullOne.viewer.admin, true);

    // Linked Peel admin sees viewer.admin = true, but list stays own-only (no ann, no threadless automation, no host thread).
    const tomList = (await (await req("/proposals", { bearer: tom.token })).json()) as { proposals: Proposal[]; viewer: { admin: boolean } };
    assert.deepEqual(tomList.viewer, { admin: true });
    assert.deepEqual(tomList.proposals.map((p) => p.id), [pTom.id], "own threads only");
    const tomOne = (await (await req(`/proposals/${pTom.id}`, { bearer: tom.token })).json()) as Proposal & { viewer: { admin: boolean } };
    assert.deepEqual(tomOne.viewer, { admin: true });

    // Linked Peel non-admin sees viewer.admin = false.
    const annList = (await (await req("/proposals", { bearer: ann.token })).json()) as { proposals: Proposal[]; viewer: { admin: boolean } };
    assert.deepEqual(annList.viewer, { admin: false });
    assert.deepEqual(annList.proposals.map((p) => p.id), [pAnn.id]);
    const annOne = (await (await req(`/proposals/${pAnn.id}`, { bearer: ann.token })).json()) as Proposal & { viewer: { admin: boolean } };
    assert.deepEqual(annOne.viewer, { admin: false });

    // Box-to-box peering token (POST /peers/tokens) for admin tom sees viewer.admin = false.
    const peerTokRes = await req("/peers/tokens", { method: "POST", bearer: KEY, body: { actor: "tom" } });
    const peerTok = ((await peerTokRes.json()) as { token: string }).token;
    const peerList = (await (await req("/proposals", { bearer: peerTok })).json()) as { proposals: Proposal[]; viewer: { admin: boolean } };
    assert.deepEqual(peerList.viewer, { admin: false });
    const peerOne = (await (await req(`/proposals/${pTom.id}`, { bearer: peerTok })).json()) as Proposal & { viewer: { admin: boolean } };
    assert.deepEqual(peerOne.viewer, { admin: false });

    // Host key and plain peer key see viewer.admin = false.
    const hostList = (await (await req("/proposals", { bearer: HOST_KEY, account: `sphinx:${tom.who.key}` })).json()) as { proposals: Proposal[]; viewer: { admin: boolean } };
    assert.deepEqual(hostList.viewer, { admin: false });
    assert.deepEqual(hostList.proposals.map((p) => p.id), [pHost.id]);
    const hostOne = (await (await req(`/proposals/${pHost.id}`, { bearer: HOST_KEY, account: `sphinx:${tom.who.key}` })).json()) as Proposal & { viewer: { admin: boolean } };
    assert.deepEqual(hostOne.viewer, { admin: false });
    const plainPeerList = (await (await req("/proposals", { bearer: PEER })).json()) as { proposals: Proposal[]; viewer: { admin: boolean } };
    assert.deepEqual(plainPeerList.viewer, { admin: false });
    assert.deepEqual(plainPeerList.proposals, []);

    // Live demotion immediately flips viewer.admin to false without renewing the token.
    await setAdmins([]);
    const demotedList = (await (await req("/proposals", { bearer: tom.token })).json()) as { proposals: Proposal[]; viewer: { admin: boolean } };
    assert.deepEqual(demotedList.viewer, { admin: false });
    assert.equal(((await (await req(`/proposals/${pTom.id}`, { bearer: tom.token })).json()) as { viewer: { admin: boolean } }).viewer.admin, false);
    assert.ok(pAuto.id);
  });

  it("linked Peel admin accepts own admin-only proposal with fresh proposal signature (sets decision.admin=true); non-admin, demoted, peering, apps-only and other user's proposals are refused", async () => {
    await boot();
    const tom = await linkPeel("tom");
    const ann = await linkPeel("ann");
    await setAdmins(["tom"]);
    const bag = strut.services as unknown as { proposals: ReturnType<typeof proposalsCapability> };

    // 1. Valid accept by linked Peel admin sets decision.admin = true.
    const p1 = await bag.proposals.propose({ step: "dev/install", input: { name: "pkg1" }, title: "Install pkg1.", approver: "admin", by: { workflow: "wf", runId: "r1", path: "wf/t", actor: "tom", session: "tom/c1" } });
    const ch1 = await proposalChallenge(p1.id);
    const ok = await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(ch1) } });
    assert.equal(ok.status, 200, await ok.clone().text());
    const applied = (await ok.json()) as Proposal;
    assert.equal(applied.status, "applied");
    assert.equal(applied.decision?.admin, true);
    assert.equal(applied.decision?.by, "tom");
    assert.deepEqual(installed, [{ name: "pkg1", by: "tom" }]);

    // Already applied → 409 even without signature.
    assert.equal((await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept" } })).status, 409);

    // Dynamic approver step (approver is function, rec.approver === "admin") also requires signature and succeeds.
    const pDyn = await bag.proposals.propose({ step: "dev/dynamic-admin", input: { name: "dyn1" }, title: "Dynamic.", approver: "admin", by: { workflow: "wf", runId: "r1", path: "wf/t", actor: "tom", session: "tom/c1" } });
    assert.equal((await req(`/proposals/${pDyn.id}/decide`, { bearer: tom.token, body: { action: "accept" } })).status, 403);
    const dynOk = await req(`/proposals/${pDyn.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(await proposalChallenge(pDyn.id)) } });
    assert.equal(dynOk.status, 200, await dynOk.clone().text());
    assert.equal(((await dynOk.json()) as Proposal).decision?.admin, true);

    // 2. Rejecting an admin proposal and accepting a non-admin proposal need no signature.
    const pRej = await bag.proposals.propose({ step: "dev/install", input: { name: "nope" }, title: "Install nope.", approver: "admin", by: { workflow: "wf", runId: "r1", path: "wf/t", actor: "tom", session: "tom/c1" } });
    const rej = await req(`/proposals/${pRej.id}/decide`, { bearer: tom.token, body: { action: "reject", reason: "no thanks" } });
    assert.equal(rej.status, 200);
    assert.equal(((await rej.json()) as Proposal).status, "rejected");

    const pWrite = await bag.proposals.propose({ step: "dev/write", input: { name: "w1", n: 1 }, title: "Write.", by: { workflow: "wf", runId: "r1", path: "wf/t", actor: "tom", session: "tom/c1" } });
    const wOk = await req(`/proposals/${pWrite.id}/decide`, { bearer: tom.token, body: { action: "accept" } });
    assert.equal(wOk.status, 200);
    assert.equal(((await wOk.json()) as Proposal).status, "applied");

    // 3. Another user's admin proposal is refused (d3 = a), even for linked admin with a valid signature.
    const pAnn = await bag.proposals.propose({ step: "dev/install", input: { name: "ann-pkg" }, title: "Install ann-pkg.", approver: "admin", by: { workflow: "wf", runId: "r2", path: "wf/t", actor: "ann", session: "ann/c1" } });
    const other = await req(`/proposals/${pAnn.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(await proposalChallenge(pAnn.id)) } });
    assert.equal(other.status, 403);
    assert.match(((await other.json()) as { error: string }).error, /not yours to decide/);

    // 4. Non-admin linked Peel account gets 403 admin_required (even with a valid signature).
    const annRefused = await req(`/proposals/${pAnn.id}/decide`, { bearer: ann.token, body: { action: "accept", signature: ann.who.signed(await proposalChallenge(pAnn.id)) } });
    assert.equal(annRefused.status, 403);
    assert.match(((await annRefused.json()) as { error: string }).error, /^admin_required: /);

    // 5. Box-to-box peering token (POST /peers/tokens for admin tom) gets 403 admin_required even with signature.
    const p2 = await bag.proposals.propose({ step: "dev/install", input: { name: "pkg2" }, title: "Install pkg2.", approver: "admin", by: { workflow: "wf", runId: "r1", path: "wf/t", actor: "tom", session: "tom/c1" } });
    const peerTok = ((await (await req("/peers/tokens", { method: "POST", bearer: KEY, body: { actor: "tom" } })).json()) as { token: string }).token;
    const peerRefused = await req(`/proposals/${p2.id}/decide`, { bearer: peerTok, body: { action: "accept", signature: tom.who.signed(await proposalChallenge(p2.id)) } });
    assert.equal(peerRefused.status, 403);
    assert.match(((await peerRefused.json()) as { error: string }).error, /^admin_required: /);

    // 6. Apps-only tokens are refused (both minted with account and via /peers/tokens).
    const appsWithAcct = personToken("tom", 60_000, { account: `sphinx:${tom.who.key}`, apps: true })!.token;
    assert.equal((await req(`/proposals/${p2.id}/decide`, { bearer: appsWithAcct, body: { action: "accept", signature: tom.who.signed(await proposalChallenge(p2.id)) } })).status, 403);
    const appsPeer = ((await (await req("/peers/tokens", { method: "POST", bearer: KEY, body: { actor: "tom", apps: true } })).json()) as { token: string }).token;
    assert.equal((await req(`/proposals/${p2.id}/decide`, { bearer: appsPeer, body: { action: "accept" } })).status, 403);

    // 7. Demoted admin gets 403 admin_required immediately.
    await setAdmins([]);
    const demoted = await req(`/proposals/${p2.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(await proposalChallenge(p2.id)) } });
    assert.equal(demoted.status, 403);
    assert.match(((await demoted.json()) as { error: string }).error, /^admin_required: /);
    assert.equal((await readProposal(proposalsRoot(dir), p2.id))!.status, "pending");
  });

  it("signature checks on admin-only Accept: missing, bad format, wrong key, wrong proposal, wrong host, expired, bad sig, and replay", async () => {
    await boot();
    const tom = await linkPeel("tom");
    const otherKey = peelKey();
    await setAdmins(["tom"]);
    const bag = strut.services as unknown as { proposals: ReturnType<typeof proposalsCapability> };

    const p1 = await bag.proposals.propose({ step: "dev/install", input: { name: "sig-pkg" }, title: "Install sig-pkg.", approver: "admin", by: { workflow: "wf", runId: "r1", path: "wf/t", actor: "tom", session: "tom/c1" } });
    const pOther = await bag.proposals.propose({ step: "dev/install", input: { name: "other-pkg" }, title: "Install other.", approver: "admin", by: { workflow: "wf", runId: "r1", path: "wf/t", actor: "tom", session: "tom/c1" } });

    // Missing signature → 403 admin_signature_required:
    const missing = await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept" } });
    assert.equal(missing.status, 403);
    assert.match(((await missing.json()) as { error: string }).error, /^admin_signature_required: /);

    const goodCh = await proposalChallenge(p1.id);

    // Bad signature formats → 400.
    for (const badSig of ["not-an-object", null, [], { key: tom.who.key, sig: "ab" }, { ...tom.who.signed(goodCh), key: "not-hex" }]) {
      const bad = await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: badSig } });
      assert.equal(bad.status, 400, JSON.stringify(badSig));
    }

    // Expired challenge → 401.
    const expired = linkChallenge({ host: BOX, proposal: p1.id }, -1)!.challenge;
    assert.equal((await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(expired) } })).status, 401);

    // Tampered HMAC → 401.
    assert.equal((await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(`${goodCh.slice(0, -2)}xx`) } })).status, 401);

    // Renewal challenge (no proposal claim) and link challenge (actor claim) → 401.
    const renewCh = ((await (await req("/people/challenge")).json()) as { challenge: string }).challenge;
    assert.equal((await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(renewCh) } })).status, 401);
    const linkCh = linkChallenge({ host: BOX, actor: "tom" })!.challenge;
    assert.equal((await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(linkCh) } })).status, 401);

    // Wrong proposal ID → 401 (does not burn the challenge for pOther).
    const otherCh = await proposalChallenge(pOther.id);
    assert.equal((await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(otherCh) } })).status, 401);

    // Wrong host → 401 (does not burn goodCh).
    assert.equal((await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, host: "other.test", body: { action: "accept", signature: tom.who.signed(goodCh) } })).status, 401);

    // Bad ln-message signature → 401 (does not burn goodCh).
    const forgedSig = { ...tom.who.signed(goodCh), sig: otherKey.signed(goodCh).sig };
    assert.equal((await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: forgedSig } })).status, 401);

    // Valid signature by a DIFFERENT Sphinx key → 403 (does not burn goodCh).
    const wrongAcct = await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: otherKey.signed(goodCh) } });
    assert.equal(wrongAcct.status, 403);
    assert.match(((await wrongAcct.json()) as { error: string }).error, /linked to this token/);

    // goodCh is still unspent after all those refusals! Fail the apply once so we can test replay on retry.
    failInstallOnce = true;
    const failed = await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(goodCh) } });
    assert.equal(failed.status, 200);
    assert.equal(((await failed.json()) as Proposal).status, "failed");

    // Replaying goodCh on the failed proposal retry is refused (401 already_used).
    const replay = await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(goodCh) } });
    assert.equal(replay.status, 401);
    assert.match(((await replay.json()) as { error: string }).error, /already used/);

    // A fresh challenge succeeds on retry.
    const retry = await req(`/proposals/${p1.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(await proposalChallenge(p1.id)) } });
    assert.equal(retry.status, 200);
    assert.equal(((await retry.json()) as Proposal).status, "applied");

    // And otherCh was not burned by the earlier wrong-proposal refusal.
    const otherOk = await req(`/proposals/${pOther.id}/decide`, { bearer: tom.token, body: { action: "accept", signature: tom.who.signed(otherCh) } });
    assert.equal(otherOk.status, 200);
    assert.equal(((await otherOk.json()) as Proposal).status, "applied");
  });

  it("@server peer launch standing (d2 = a): linked Peel admin gets peerAccount + personIsAdmin + proposal/standing; peering and host tokens stay non-admin", async () => {
    const seen: Array<{ wf: string; standing: boolean | undefined; isAdmin: boolean | undefined; proposed?: string; err?: string }> = [];
    const probe = defineStep({
      type: "dev/probe",
      input: z.object({ startJob: z.boolean().default(false), tryPropose: z.boolean().default(false) }),
      output: z.any(),
      async run(cfg, c) {
        const bag = c.services as { proposals: ReturnType<typeof proposalsCapability>; jobs: { launch(o: unknown): Promise<unknown> } };
        const standStep = c.registry!["proposal/standing"]!;
        const st = (await standStep.run({}, c)) as { admin?: boolean };
        const adm = await bag.proposals.personIsAdmin!(c.runId);
        let proposed: string | undefined;
        let err: string | undefined;
        if (cfg.tryPropose) {
          const tool = buildRegistryTools(["dev/install"], { "dev/install": install }, c, (d: unknown) => d, { approve: new Set(["dev/install"]), session: `${c.actor}/s1` })["dev_install"] as { execute(a: unknown, o: unknown): Promise<unknown> };
          try {
            const r = (await tool.execute({ name: "from-peel" }, { strutToolPath: `${c.path}/001-dev_install` })) as { proposal: string };
            proposed = r.proposal;
          } catch (e) {
            err = e instanceof Error ? e.message : String(e);
          }
        }
        seen.push({ wf: c.workflow ?? "", standing: st.admin, isAdmin: adm, ...(proposed ? { proposed } : {}), ...(err ? { err } : {}) });
        if (cfg.startJob) {
          await bag.jobs.launch({ job: `j-${c.runId}`, workflow: "job", input: { tryPropose: cfg.tryPropose }, from: c.runId, ...(c.actor ? { actor: c.actor } : {}) });
        }
        return {};
      },
    });
    await boot([probe]);
    await strut.workspace.publishWorkflow(
      "turn",
      "v1",
      'name: turn\npeer: person\nparams:\n  wake: "w"\ninput:\n  session: { type: string, required: false }\n  startJob: { type: boolean, required: false }\n  tryPropose: { type: boolean, required: false }\nsteps:\n  - id: s\n    type: dev/probe\n    config:\n      startJob: "{{ input.startJob }}"\n      tryPropose: "{{ input.tryPropose }}"\n',
    );
    await strut.workspace.publishWorkflow(
      "job",
      "v1",
      'name: job\ninput:\n  tryPropose: { type: boolean, required: false }\nsteps:\n  - id: s\n    type: dev/probe\n    config:\n      tryPropose: "{{ input.tryPropose }}"\n',
    );
    const wait = async (n: number) => {
      for (let i = 0; i < 200 && seen.length < n; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(seen.length, n, JSON.stringify(seen));
      return seen.splice(0);
    };

    const tom = await linkPeel("tom");
    await setAdmins(["tom"]);

    // 1. Linked Peel admin launch records peerAccount: true, gets admin standing on turn & child job, and can propose admin-only step.
    const r1 = await req("/workflows/turn/run", { bearer: tom.token, body: { input: { session: "tom/chat1", startJob: true, tryPropose: true } } });
    assert.equal(r1.status, 202, await r1.clone().text());
    const { runId: run1 } = (await r1.json()) as { runId: string };
    const [t1, j1] = await wait(2);
    assert.deepEqual([t1!.wf, t1!.standing, t1!.isAdmin], ["turn", true, true]);
    assert.ok(t1!.proposed, "linked admin turn proposed admin-only step");
    assert.deepEqual([j1!.wf, j1!.standing, j1!.isAdmin], ["job", true, true]);
    assert.ok(j1!.proposed, "child job inherited linked admin standing");

    // Verify run.start has peerAccount: true, readRunStart keeps it, and publicEvent strips it.
    const events1 = await strut.store.getRunEvents("turn", run1);
    const start1 = readRunStart(events1);
    assert.equal(start1?.peerPerson, true);
    assert.equal(start1?.peerAccount, true);
    const rawStart1 = events1.find((e) => e.type === "run.start")!;
    assert.equal("peerAccount" in publicEvent(rawStart1, (p) => p), false, "PRIVATE_RUN_FIELDS strips peerAccount");

    // Versioned launch endpoint also sets peerAccount: true.
    const r1v = await req("/workflows/turn/v1/run", { bearer: tom.token, body: { input: { session: "tom/chat1", startJob: false, tryPropose: false } } });
    assert.equal(r1v.status, 202, await r1v.clone().text());
    const { runId: run1v } = (await r1v.json()) as { runId: string };
    const [t1v] = await wait(1);
    assert.deepEqual([t1v!.standing, t1v!.isAdmin], [true, true]);
    assert.equal(readRunStart(await strut.store.getRunEvents("turn", run1v))?.peerAccount, true);

    // 2. Box-to-box peering token (POST /peers/tokens for the SAME admin actor tom) does NOT get peerAccount or admin standing,
    //    and cannot resume a peerAccount run.
    const peerTok = ((await (await req("/peers/tokens", { method: "POST", bearer: KEY, body: { actor: "tom" } })).json()) as { token: string }).token;
    const rPeer = await req("/workflows/turn/run", { bearer: peerTok, body: { input: { session: "tom/chat2", startJob: false, tryPropose: true } } });
    assert.equal(rPeer.status, 202, await rPeer.clone().text());
    const { runId: runPeer } = (await rPeer.json()) as { runId: string };
    const [tPeer] = await wait(1);
    assert.deepEqual([tPeer!.standing, tPeer!.isAdmin], [false, false]);
    assert.match(tPeer!.err ?? "", /^admin_required:/);
    assert.equal(readRunStart(await strut.store.getRunEvents("turn", runPeer))?.peerAccount, undefined);

    const badResume = await req(`/workflows/turn/runs/${run1}/resume`, { bearer: peerTok, body: { from: "turn/s" } });
    assert.equal(badResume.status, 403, "box-to-box peering token cannot resume a peerAccount run");
    const goodResume = await req(`/workflows/turn/runs/${run1}/resume`, { bearer: tom.token, body: { from: "turn/s" } });
    assert.equal(goodResume.status, 202, await goodResume.clone().text());
    await wait(2);

    // 3. Host key (origin: "host" for tom's linked Sphinx account) stays strictly non-admin.
    const rHost = await req("/workflows/turn/run", { bearer: HOST_KEY, account: `sphinx:${tom.who.key}`, body: { input: { session: "host/sphinx/t1", startJob: false, tryPropose: true } } });
    assert.equal(rHost.status, 202, await rHost.clone().text());
    const [tHost] = await wait(1);
    assert.deepEqual([tHost!.standing, tHost!.isAdmin], [false, false]);
    assert.match(tHost!.err ?? "", /^admin_required:/);

    // 4. Live demotion immediately flips standing on subsequent Peel runs to false.
    await setAdmins([]);
    const rDemoted = await req("/workflows/turn/run", { bearer: tom.token, body: { input: { session: "tom/chat1", startJob: false, tryPropose: true } } });
    assert.equal(rDemoted.status, 202, await rDemoted.clone().text());
    const [tDemoted] = await wait(1);
    assert.deepEqual([tDemoted!.standing, tDemoted!.isAdmin], [false, false]);
    assert.match(tDemoted!.err ?? "", /^admin_required:/);
  });
});

