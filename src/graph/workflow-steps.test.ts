import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { extractWorkflowSteps } from "./workflow-steps.js";

describe("extractWorkflowSteps", () => {
  it("returns an empty graph for invalid, empty, or step-less input", () => {
    const empty = { steps: [], entryPaths: [], nextEdges: [], childEdges: [] };
    assert.deepEqual(extractWorkflowSteps(""), empty);
    assert.deepEqual(extractWorkflowSteps("not: [valid: yaml"), empty);
    assert.deepEqual(extractWorkflowSteps("name: empty\n"), empty);
    assert.deepEqual(extractWorkflowSteps({ name: "empty", steps: [] }), empty);
    assert.deepEqual(extractWorkflowSteps(null), empty);
  });

  it("extracts implicit sequential ordering for a linear workflow", () => {
    const yamlStr = `
name: linear
steps:
  - id: fetch
    type: http
    config:
      url: "https://example.com"
  - id: parse
    type: transform
    config:
      expr: "{{ fetch.body }}"
  - id: notify
    type: log
    config:
      message: "done"
`;
    const g = extractWorkflowSteps(yamlStr);
    assert.deepEqual(g.entryPaths, ["fetch"]);
    assert.deepEqual(g.nextEdges, [
      { from: "fetch", to: "parse" },
      { from: "parse", to: "notify" },
    ]);
    assert.deepEqual(g.childEdges, []);
    assert.deepEqual(
      g.steps.map((s) => ({
        step_id: s.step_id,
        step_path: s.step_path,
        step_type: s.step_type,
        step_index: s.step_index,
      })),
      [
        { step_id: "fetch", step_path: "fetch", step_type: "http", step_index: 0 },
        { step_id: "parse", step_path: "parse", step_type: "transform", step_index: 1 },
        { step_id: "notify", step_path: "notify", step_type: "log", step_index: 2 },
      ],
    );
    assert.equal(g.steps[0]!.config_json, JSON.stringify({ url: "https://example.com" }));
  });

  it("handles parallel fan-out, fan-in, explicit depends, and depends: [] entry points", () => {
    const yamlStr = `
name: parallel
steps:
  - id: a
    type: log
    config: { message: "a" }
  - id: b
    type: log
    depends: []
    config: { message: "b" }
  - id: c1
    type: log
    depends: a
    config: { message: "c1" }
  - id: c2
    type: log
    depends: [a, a, nonexistent]
    config: { message: "c2" }
  - id: join
    type: pack
    depends: [b, c1, c2]
    config: {}
`;
    const g = extractWorkflowSteps(yamlStr);
    assert.deepEqual(g.entryPaths, ["a", "b"]);
    assert.deepEqual(g.nextEdges, [
      { from: "a", to: "c1" },
      { from: "a", to: "c2" },
      { from: "b", to: "join" },
      { from: "c1", to: "join" },
      { from: "c2", to: "join" },
    ]);
  });

  it("records when_gate booleans for if-gated branches", () => {
    const yamlStr = `
name: gated
steps:
  - id: check
    type: if
    config: { condition: "{{ input.ok }}" }
  - id: yes_branch
    type: log
    depends: check
    when: true
    config: { message: "yes" }
  - id: no_branch
    type: log
    depends: check
    when: false
    config: { message: "no" }
`;
    const g = extractWorkflowSteps(yamlStr);
    assert.deepEqual(g.entryPaths, ["check"]);
    assert.deepEqual(g.nextEdges, [
      { from: "check", to: "yes_branch" },
      { from: "check", to: "no_branch" },
    ]);
    assert.equal(g.steps[0]!.when_gate, undefined);
    assert.equal(g.steps[1]!.when_gate, true);
    assert.equal(g.steps[2]!.when_gate, false);
  });

  it("extracts nested inline steps for foreach, loop, and options.onError recursively", () => {
    const yamlStr = `
name: nested
steps:
  - id: fetch
    type: http
    config: { url: "https://example.com" }
    options:
      onError:
        id: recover
        type: pack
        config: { fallback: true }
  - id: process_changes
    type: foreach
    config:
      items: "{{ fetch.items }}"
      body:
        id: retry_loop
        type: loop
        config:
          maxIterations: 3
          until: "{{ $current.done }}"
          body:
            id: handle
            type: log
            config: { message: "{{ $current }}" }
            options:
              onError:
                id: handle_err
                type: log
                config: { message: "err" }
    options:
      onError:
        id: batch_err
        type: log
        config: { message: "batch failed" }
`;
    const g = extractWorkflowSteps(yamlStr);
    assert.deepEqual(g.entryPaths, ["fetch"]);
    assert.deepEqual(g.nextEdges, [{ from: "fetch", to: "process_changes" }]);
    assert.deepEqual(g.childEdges, [
      { parent: "fetch", child: "fetch.onError" },
      { parent: "process_changes", child: "process_changes.retry_loop" },
      { parent: "process_changes.retry_loop", child: "process_changes.retry_loop.handle" },
      { parent: "process_changes.retry_loop.handle", child: "process_changes.retry_loop.handle.onError" },
      { parent: "process_changes", child: "process_changes.onError" },
    ]);

    const byPath = new Map(g.steps.map((s) => [s.step_path, s]));
    assert.equal(byPath.get("fetch.onError")!.step_id, "recover");
    assert.equal(byPath.get("fetch.onError")!.parent_step_id, "fetch");
    assert.equal(byPath.get("fetch.onError")!.step_index, 0);

    assert.equal(byPath.get("process_changes.retry_loop")!.parent_step_id, "process_changes");
    assert.equal(byPath.get("process_changes.retry_loop")!.step_index, 0);
    assert.equal(byPath.get("process_changes.onError")!.step_id, "batch_err");
    assert.equal(byPath.get("process_changes.onError")!.parent_step_id, "process_changes");
    assert.equal(byPath.get("process_changes.onError")!.step_index, 1);

    assert.equal(byPath.get("process_changes.retry_loop.handle")!.parent_step_id, "process_changes.retry_loop");
    assert.equal(byPath.get("process_changes.retry_loop.handle.onError")!.step_id, "handle_err");
    assert.equal(byPath.get("process_changes.retry_loop.handle.onError")!.parent_step_id, "process_changes.retry_loop.handle");
  });

  it("parses pinned step types via parseStepRef and preserves subflow config", () => {
    const yamlStr = `
name: pinned
steps:
  - id: custom
    type: my/tool@v2
    config: { x: 1 }
  - id: child
    type: subflow
    config: { workflow: other-wf, version: v1 }
`;
    const g = extractWorkflowSteps(yamlStr);
    assert.equal(g.steps[0]!.step_type, "my/tool");
    assert.equal(g.steps[0]!.step_version, "v2");
    assert.equal(g.steps[1]!.step_type, "subflow");
    assert.equal(g.steps[1]!.step_version, undefined);
    assert.equal(g.steps[1]!.config_json, JSON.stringify({ workflow: "other-wf", version: "v1" }));
  });
});
