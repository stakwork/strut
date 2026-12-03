import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { exportBundle, importBundle, parseBundle, type BundleTarget } from "./workflow-bundle.js";

const wf = (...children: string[]) =>
  `steps:\n${children.map((c, i) => `  - id: s${i}\n    type: subflow\n    config:\n      workflow: ${c}\n`).join("") || "  - id: a\n    type: log\n    config: {}\n"}`;

function store(files: Record<string, string>): BundleTarget & { files: Record<string, string> } {
  const versions: Record<string, string[]> = Object.fromEntries(Object.keys(files).map((n) => [n, ["v1"]]));
  return {
    files,
    async getWorkflowMetadata(n) {
      const v = versions[n];
      return v ? { active: v[v.length - 1]!, versions: Object.fromEntries(v.map((x) => [x, {}])) } : null;
    },
    async getWorkflowSource(n) {
      return files[n]!;
    },
    async publishWorkflow(n, v, y) {
      files[n] = y;
      (versions[n] ??= []).push(v);
    },
  };
}

describe("workflow bundles", () => {
  it("exports children recursively, de-duplicated and cycle-safe", async () => {
    const src = store({ a: wf("b", "c"), b: wf("c", "a"), c: wf() });
    const bundle = await exportBundle(src, "a");
    assert.deepEqual(bundle.workflows.map((w) => w.name).sort(), ["a", "b", "c"]);
    assert.equal(bundle.missing, undefined);
  });

  it("reports missing and templated children", async () => {
    const src = store({ a: wf("gone", "{{ input.x }}") });
    const bundle = await exportBundle(src, "a");
    assert.equal(bundle.workflows.length, 1);
    assert.equal(bundle.missing?.length, 2);
    await assert.rejects(exportBundle(src, "nope"));
  });

  it("imports: creates, skips by default, versions on request", async () => {
    const bundle = await exportBundle(store({ a: wf("b"), b: wf() }), "a");
    const dst = store({ b: "steps:\n  - id: z\n    type: log\n    config: {}\n" });
    const first = await importBundle(dst, bundle);
    assert.deepEqual(first.map((r) => [r.name, r.status]), [["a", "created"], ["b", "skipped"]]);
    const second = await importBundle(dst, bundle, "version");
    assert.deepEqual(second.map((r) => [r.name, r.status, r.version]), [["a", "unchanged", "v1"], ["b", "versioned", "v2"]]);
  });

  it("refuses a malformed bundle", () => {
    assert.throws(() => parseBundle({ format: "x" }));
    assert.throws(() => parseBundle({ format: "strut-workflows", version: 1, workflows: [{ name: "a", yaml: "" }, { name: "a", yaml: "" }] }));
  });
});
