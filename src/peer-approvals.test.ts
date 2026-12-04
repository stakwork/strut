import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryPeerApprovals } from "./peer-approvals.js";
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
