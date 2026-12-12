/**
 * The page Tasks' links open while Tasks is out of the public view
 * (`tasksStandIn`, ./tasks-seed.ts): the worker page of the package that
 * answers `human`, in the public view. The routes that open it are in
 * src/packages/worker-steps.test.ts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TASKS_APP, tasksStandIn } from "./tasks-seed.js";

const WORKER: Record<string, string | undefined> = {
  "acme/work/tasks": "acme/work",
  "acme/work/a-page": "acme/work",
  "acme/work/desk": undefined,
  "acme/other/tasks": "acme/other",
  "scanner/book": "acme/work",
};
const manifestOf = async (name: string) => (name in WORKER ? { manifest: { worker: WORKER[name] } } : null);

describe("tasksStandIn", () => {
  it("is the human-provider package's own worker page in the public view, the first by name", async () => {
    assert.equal(await tasksStandIn({ provider: "acme/work", publicApps: ["acme/work/tasks", "acme/work/desk", "acme/work/a-page"], manifestOf }), "acme/work/a-page");
    assert.equal(await tasksStandIn({ provider: "acme/work", publicApps: ["acme/work/desk", "acme/work/tasks"], manifestOf }), "acme/work/tasks");
  });

  it("is none while Tasks is in the public view, with no provider, or with no page of its own that says so", async () => {
    assert.equal(await tasksStandIn({ provider: "acme/work", publicApps: [TASKS_APP, "acme/work/tasks"], manifestOf }), null, "Tasks is itself");
    assert.equal(await tasksStandIn({ provider: undefined, publicApps: ["acme/work/tasks"], manifestOf }), null, "nobody answers human");
    assert.equal(await tasksStandIn({ provider: "acme/work", publicApps: ["acme/work/desk", "acme/other/tasks"], manifestOf }), null, "another package's page, or one that is no worker page");
    assert.equal(await tasksStandIn({ provider: "acme/work", publicApps: ["scanner/book"], manifestOf }), null, "a page outside the package, whatever it says");
    assert.equal(await tasksStandIn({ provider: "acme/work", publicApps: ["acme/work/tasks"], manifestOf: async () => Promise.reject(new Error("gone")) }), null);
  });
});
