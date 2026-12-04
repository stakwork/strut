import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryPeerApprovals } from "./peer-approvals.js";
import { z } from "zod";
import { defineStep, flow, step, type StepRegistry } from "./core.js";
import { runWorkflow } from "./runner.js";
import { MemoryRunStore } from "./store.js";
import { requireApproval } from "./proposals.js";

const key = { workflow: "morning-inbox", peer: "peel", peerWorkflow: "jamie-open-loops" };
const approval = { ...key, at: "2026-12-04T00:00:00Z" };
const ctxWith = (peerApprovals: unknown, workflow = "morning-inbox") =>
  ({ runId: "r", path: `${workflow}/ask`, workflow, services: { proposals: { hostGates: () => true }, peerApprovals } }) as any;

test("a standing approval opens exactly its workflow, peer and peer workflow", async () => {
  const store = memoryPeerApprovals();
  await store.add(approval);
  await requireApproval("strut/run-workflow", ctxWith(store), { peer: "peel", workflow: "jamie-open-loops" });
  for (const [wf, peer, pw] of [["other", "peel", "jamie-open-loops"], ["morning-inbox", "acme", "jamie-open-loops"], ["morning-inbox", "peel", "other"]] as const) {
    await assert.rejects(requireApproval("strut/run-workflow", ctxWith(store, wf), { peer, workflow: pw }), /needs the person's approval/);
  }
});

test("removing it closes the gate again; no target never passes", async () => {
  const store = memoryPeerApprovals();
  await store.add(approval);
  assert.equal(await store.remove(key), true);
  assert.equal(await store.remove(key), false);
  await assert.rejects(requireApproval("strut/run-workflow", ctxWith(store), { peer: "peel", workflow: "jamie-open-loops" }), /needs the person's approval/);
  await store.add(approval);
  await assert.rejects(requireApproval("strut/run-workflow", ctxWith(store)), /needs the person's approval/);
});

test("an ungated host is unchanged", async () => {
  await requireApproval("strut/run-workflow", { runId: "r", path: "w", services: {} } as any, { peer: "p", workflow: "w" });
});

// The real call is made by `inbox-ask-peer`, a subflow of `morning-inbox`: the
// step sees the RUN's workflow, so the person approves `morning-inbox`.
test("a subflow's step is matched on the root workflow, not the helper's name", async () => {
  const gate = defineStep({
    type: "gate",
    input: z.any(),
    output: z.any(),
    async run(_cfg, ctx) {
      try {
        await requireApproval("strut/run-workflow", ctx, { peer: "peel", workflow: "jamie-open-loops" });
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
  });
  const helper = flow("inbox-ask-peer", { input: z.object({}), steps: [step("call", "gate", {})] });
  const root = (name: string) => flow(name, { input: z.object({}), steps: [step("ask", "subflow", { workflow: "inbox-ask-peer", input: {} })] });
  const run = async (name: string, store: ReturnType<typeof memoryPeerApprovals>) => {
    const res = await runWorkflow(root(name), {}, { gate } as unknown as StepRegistry, {
      store: new MemoryRunStore(),
      workspace: { getWorkflow: async () => helper } as never,
      services: { proposals: { hostGates: () => true }, peerApprovals: store },
    } as never);
    return JSON.stringify(res);
  };
  const byRoot = memoryPeerApprovals();
  await byRoot.add(approval);
  assert.match(await run("morning-inbox", byRoot), /"ok":true/);
  assert.match(await run("some-other-root", byRoot), /"ok":false/);
  // Naming the helper does not open it: the approval is of the root the person recognises.
  const byHelper = memoryPeerApprovals();
  await byHelper.add({ ...approval, workflow: "inbox-ask-peer" });
  assert.match(await run("morning-inbox", byHelper), /"ok":false/);
});
