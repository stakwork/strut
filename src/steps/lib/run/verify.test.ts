/** `run/verify` — the workflow instrument: one run, held to what is expected, the check contract back. */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut, type Strut } from "../../../createStrut.js";
import { MemoryRunStore } from "../../../store.js";
import { WorkspaceManager } from "../../../workspace.js";
import { mapCheckResult } from "../../../verify.js";
import { defineStep, type AnyStepDef } from "../../../core.js";
import { createRegistry } from "../../registry.js";
import { z } from "zod";

const fail = defineStep({
  type: "test/fail",
  input: z.object({ message: z.string() }),
  output: z.any(),
  run: async ({ message }) => {
    throw new Error(message);
  },
});

let root = "";
let strut: Strut;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "strut-run-verify-"));
  strut = await createStrut({
    workspace: new WorkspaceManager(join(root, "ws")),
    store: new MemoryRunStore(),
    registry: await createRegistry([fail] as AnyStepDef[]),
    dataDir: join(root, "data"),
    serveUi: false, scheduler: false, autoResume: false, stt: false, views: false, jamie: false, knowledge: false, earnings: false, concepts: false,
    systemWorkflows: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false, job: false, builder: false, orchestrator: false,
  });
  const yaml = (lines: string[]) => `${lines.join("\n")}\n`;
  await strut.workspace.publishWorkflowByContent(
    "count",
    yaml(["name: count", "input:", "  items: { type: json }", "steps:", "  - id: out", "    type: pack", "    config:", '      n: "{{ input.items.length }}"', '      first: "{{ input.items[0] }}"', '      label: "{{ input.items.length }} items"']),
  );
  await strut.workspace.publishWorkflowByContent("boom", yaml(["name: boom", "steps:", "  - id: no", "    type: test/fail", '    config: { message: "Quote not found in transcript" }']));
});
after(async () => {
  await strut?.close();
  await rm(root, { recursive: true, force: true });
});

async function verify(config: Record<string, unknown>): Promise<Record<string, any>> {
  const res = await strut.app.fetch(new Request("http://strut.local/steps/run%2Fverify/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ config }) }));
  const body = (await res.json()) as { status?: string; output?: Record<string, any>; error?: unknown };
  assert.equal(body.status, "success", JSON.stringify(body.error ?? body));
  return body.output!;
}

describe("run/verify", () => {
  it("supports when the run ends as expected and each path holds its value; a number matches the same number as text", async () => {
    const out = await verify({ workflow: "count", input: { items: ["a", "b"] }, expect: { output: { n: 2, first: "a" }, contains: ["2 items"], not_contains: ["c"] } });
    assert.equal(out["supports"], true, out["content"]);
    assert.equal(out["status"], "success");
    assert.ok(out["runId"]);
    assert.deepEqual(mapCheckResult("run/verify", { status: "success", output: out } as never), { kind: "evidence", supports: true, content: out["content"] });
  });

  it("refutes, naming each thing that differs, and says what the run answered", async () => {
    const out = await verify({ workflow: "count", input: { items: ["a"] }, expect: { output: { n: 2, missing: true }, contains: ["2 items"], not_contains: ["1 items"] } });
    assert.equal(out["supports"], false);
    assert.deepEqual(out["failed"], ['n = 1, expected 2', "missing = nothing, expected true", 'the answer does not hold "2 items"', 'the answer holds "1 items"']);
    assert.match(out["content"], /it answered \{/);
  });

  it("holds an expected error to its message, and refutes an error nobody expected", async () => {
    const expected = await verify({ workflow: "boom", expect: { status: "error", contains: ["not found"] } });
    assert.equal(expected["supports"], true, expected["content"]);
    const unexpected = await verify({ workflow: "boom" });
    assert.equal(unexpected["supports"], false);
    assert.match(unexpected["content"], /ended error \(Quote not found in transcript\), expected success/);
    const wrong = await verify({ workflow: "count", input: { items: [] }, expect: { status: "error" } });
    assert.equal(wrong["supports"], false);
    assert.match(wrong["content"], /ended success, expected error/);
    // Either end, when what matters is what it never says.
    for (const workflow of ["boom", "count"]) {
      const either = await verify({ workflow, input: { items: [] }, expect: { status: ["success", "error"], not_contains: ["secret"] } });
      assert.equal(either["supports"], true, either["content"]);
    }
  });

  it("refutes a workflow that is not there, or a launch it refuses: the work's failure, not the instrument's", async () => {
    const out = await verify({ workflow: "no-such-workflow", input: {} });
    assert.equal(out["supports"], false);
    assert.match(out["content"], /no-such-workflow did not run/);
  });
});
