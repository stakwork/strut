import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { Automation } from "../automations.js";
import type { GraphBackend } from "../graph/backend.js";
import { noteRun } from "../graph/errors.js";
import type { PublishOptions, WorkspaceStore } from "../workspace.js";
import { contentHash } from "../version.js";
import { manifestSchema } from "../apps/manifest.js";

/**
 * The `WorkspaceStore` contract as tests — one behavioral suite every
 * backend (file, path-less wrapper, graph) must pass. A backend that needs
 * a different assertion here is a backend that changed the contract.
 */

const STEP_SRC = (type: string, desc: string) => `import { z } from "zod";
import { defineStep } from "strut";
export default defineStep({
  type: ${JSON.stringify(type)},
  description: ${JSON.stringify(desc)},
  input: z.object({}),
  output: z.any(),
  async run() { return ${JSON.stringify(desc)}; },
});
`;

// ── Workspace store ────────────────────────────────────────────────────────

/** An app manifest with the defaults filled (what a build hands the store). */
const APP = (title: string, workflows: string[] = []) => manifestSchema.parse({ title, grants: { workflows } });

export interface WorkspaceImpl {
  name: string;
  /** Build a fresh, empty store. `dir` is a fresh temp dir the case owns. */
  make: (dir: string) => Promise<WorkspaceStore> | WorkspaceStore;
  /** Reset backend state between cases (graph wipe, …). */
  reset?: () => Promise<void>;
  /** The graph the store keeps its records in, where it is one: what the rest of strut writes beside them is checked too. */
  graph?: () => GraphBackend;
  /** `describe` skip reason (e.g. no live database configured). */
  skip?: string | false;
}

export function workspaceConformance(impl: WorkspaceImpl): void {
  describe(`WorkspaceStore conformance: ${impl.name}`, { skip: impl.skip ?? false }, () => {
    let dir: string;
    let ws: WorkspaceStore;
    beforeEach(async () => {
      dir = join(tmpdir(), `strut-conf-ws-${randomUUID()}`);
      await mkdir(dir, { recursive: true });
      await impl.reset?.();
      ws = await impl.make(dir);
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    const steps = [{ id: "a", type: "log", config: { message: "hi" } }];

    it("workflow publish → list → metadata → source → hash round-trip", async () => {
      await ws.publishWorkflow("wf", "v1", { steps }, "first", "exp", "me");
      const list = await ws.listWorkflows();
      assert.deepEqual(
        list.map((w) => [w.name, w.activeVersion, w.versions, w.description, w.category, w.publisher]),
        [["wf", "v1", ["v1"], "first", "exp", "me"]],
      );
      assert.equal("lastRunAt" in list[0]!, false, "runs are the run store's — never listed here");
      assert.equal(list[0]!.activeSource, undefined, "no source recorded, none listed");
      await ws.publishWorkflowByContent("seeded", "name: seeded\nsteps: []\n", undefined, undefined, undefined, { source: "seed" });
      assert.equal((await ws.listWorkflows()).find((w) => w.name === "seeded")?.activeSource, "seed", "the active version's source");
      await ws.deleteWorkflow("seeded");
      const meta = await ws.getWorkflowMetadata("wf");
      assert.equal(meta?.active, "v1");
      assert.equal(meta?.publisher, "me");
      assert.equal(await ws.getWorkflowMetadata("nope"), null);
      const src = await ws.getWorkflowSource("wf", "v1");
      assert.ok(src.includes("type: log"));
      assert.equal(typeof (await ws.getWorkflowHash("wf")), "string");
      assert.equal(await ws.getWorkflowHash("nope"), null);
      assert.equal((await ws.getWorkflow("wf")).steps.length, 1);
      assert.equal((await ws.getWorkflowVersion("wf", "v1")).steps.length, 1);
      await assert.rejects(() => ws.getWorkflow("nope"), /not found/);
    });

    it("a declared input block round-trips through a steps-form publish and builds the flow's schema", async () => {
      const input = { url: { type: "string" as const }, limit: { type: "number" as const, default: 10 } };
      await ws.publishWorkflow("wf", "v1", { steps, input });
      const flow = await ws.getWorkflow("wf");
      assert.deepEqual(flow.inputBlock, input);
      assert.equal(flow.input.safeParse({}).success, false);
      assert.deepEqual(flow.input.parse({ url: "x" }), { url: "x", limit: 10 });
      await assert.rejects(
        () => ws.publishWorkflow("wf", "v2", { steps, input: { n: { type: "number" as const, default: "x" } } }),
        /is not a number/,
      );
    });

    it("versions, active switching, content dedup, category, params", async () => {
      await ws.publishWorkflow("wf", "v1", { steps, params: { greeting: "old" } });
      const first = await ws.publishWorkflowByContent("wf", await ws.getWorkflowSource("wf", "v1"));
      assert.equal(first.changed, false, "same content → no new version");
      assert.equal(first.version, "v1");
      const second = await ws.publishWorkflowByContent(
        "wf",
        (await ws.getWorkflowSource("wf", "v1")).replace("old", "new"),
      );
      assert.equal(second.changed, true);
      assert.notEqual(second.version, "v1");
      assert.equal((await ws.getWorkflowMetadata("wf"))?.active, second.version);
      await ws.setActiveVersion("wf", "v1");
      assert.equal((await ws.getWorkflowMetadata("wf"))?.active, "v1");
      await assert.rejects(() => ws.setActiveVersion("wf", "v99"));
      await ws.setWorkflowCategory("wf", "cat");
      assert.equal((await ws.getWorkflowMetadata("wf"))?.category, "cat");
      const p = await ws.setParam("wf", "greeting", "newer");
      assert.deepEqual([p.before, p.after], ["old", "newer"]);
      assert.equal((await ws.getWorkflow("wf")).params?.["greeting"], "newer");
    });

    it("automations are workflow-level metadata: they round-trip and survive every other write", async () => {
      const automations: Automation[] = [
        { id: "a-1", name: "Morning", enabled: true, trigger: { type: "schedule", every: "day", at: ["09:00"], tz: "UTC" }, input: { since: "{{ last.output.id }}" } },
        { id: "a-2", name: "Paused", enabled: false, trigger: { type: "schedule", every: "week", on: ["mon"], at: ["08:00"], tz: "America/New_York" }, input: {} },
      ];
      const stored = async () => (await ws.getWorkflowMetadata("wf"))?.automations;
      await ws.publishWorkflow("wf", "v1", { steps, params: { greeting: "old" } });
      assert.equal(await stored(), undefined, "absent until set");
      await assert.rejects(() => ws.setWorkflowAutomations("nope", automations));

      await ws.setWorkflowAutomations("wf", automations);
      assert.deepEqual(await stored(), automations);
      assert.deepEqual((await ws.listWorkflows()).find((w) => w.name === "wf")?.automations, automations, "the list entry carries them");
      assert.equal((await ws.getWorkflowMetadata("wf"))?.active, "v1", "no version is published");

      const source = await ws.getWorkflowSource("wf", "v1");
      await ws.publishWorkflowByContent("wf", source); // no-op publish
      const next = await ws.publishWorkflowByContent("wf", source.replace("old", "new"));
      await ws.setWorkflowCategory("wf", "cat");
      await ws.setActiveVersion("wf", "v1");
      await ws.setParam("wf", "greeting", "newer");
      assert.equal(next.changed, true);
      assert.deepEqual(await stored(), automations, "survives publish, category, active switch, setParam");
      assert.equal((await ws.getWorkflowMetadata("wf"))?.category, "cat");

      await ws.setWorkflowAutomations("wf", []);
      assert.equal(await stored(), undefined, "an empty list clears the field");
      assert.equal((await ws.listWorkflows()).find((w) => w.name === "wf")?.automations, undefined);
    });

    it("deleteWorkflow removes every version and all metadata; the name starts over", async () => {
      const automations: Automation[] = [
        { id: "a-1", name: "Morning", enabled: true, trigger: { type: "schedule", every: "day", at: ["09:00"], tz: "UTC" }, input: {} },
      ];
      await ws.publishWorkflow("wf", "v1", { steps, params: { greeting: "old" } }, "first", "exp");
      await ws.publishWorkflowByContent("wf", (await ws.getWorkflowSource("wf", "v1")).replace("old", "new"));
      await ws.setWorkflowAutomations("wf", automations);
      await ws.setWorkflowOwner("wf", "alice-1");
      await ws.setWorkflowRunCap("wf", 2.5);
      await ws.publishWorkflowByContent("wf", (await ws.getWorkflowSource("wf", "v1")).replace("old", "theirs"), undefined, undefined, "ai");
      await ws.publishWorkflow("other", "v1", { steps });

      assert.equal(await ws.deleteWorkflow("wf"), true);
      assert.equal(await ws.deleteWorkflow("wf"), false, "already gone");
      assert.equal(await ws.deleteWorkflow("never"), false);
      assert.deepEqual((await ws.listWorkflows()).map((w) => w.name), ["other"]);
      assert.equal(await ws.getWorkflowMetadata("wf"), null);
      assert.equal(await ws.getWorkflowHash("wf"), null);
      await assert.rejects(() => ws.getWorkflow("wf"), /not found/);

      // The name is free, and nothing of the old one rides along.
      assert.equal((await ws.createWorkflow("wf", { steps })).name, "wf");
      const meta = await ws.getWorkflowMetadata("wf");
      assert.deepEqual(Object.keys(meta!.versions), ["v1"]);
      assert.equal(meta!.active, "v1");
      assert.equal(meta!.category, undefined);
      assert.equal(meta!.owner, undefined);
      assert.equal(meta!.maxRunCostUsd, undefined);
      assert.equal(meta!.automations, undefined);
      assert.equal(meta!.publisher, undefined, "a new workflow carries no stamp of the old one");
    });

    it("the publisher stamp: set by a publish that writes a version, kept by one that carries none, never by known content", async () => {
      const stamp = async () => (await ws.getWorkflowMetadata("wf"))?.publisher;
      await ws.publishWorkflow("wf", "v1", { steps });
      const v1 = await ws.getWorkflowSource("wf", "v1");
      assert.equal(await stamp(), undefined);

      // The meta surface writes a version over a person's workflow: stamped.
      await ws.publishWorkflowByContent("wf", v1.replace("hi", "bye"), undefined, undefined, "ai", { source: "agent" });
      assert.equal(await stamp(), "ai");
      assert.equal((await ws.listWorkflows()).find((w) => w.name === "wf")?.publisher, "ai");
      assert.equal((await ws.getWorkflowMetadata("wf"))!.versions["v2"]!.source, "agent");

      // A person's publish keeps it; so does republishing known content.
      await ws.publishWorkflowByContent("wf", v1.replace("hi", "again"), undefined, undefined, undefined, { source: "ui" });
      assert.equal(await stamp(), "ai", "a person's publish keeps the stamp");
      await ws.publishWorkflowByContent("other", v1, undefined, undefined, undefined);
      await ws.publishWorkflowByContent("other", v1, undefined, undefined, "ai");
      assert.equal((await ws.getWorkflowMetadata("other"))?.publisher, undefined, "known content never re-stamps");
    });

    it("owner and run cap are workflow-level metadata: set, survive a publish, clear", async () => {
      const meta = () => ws.getWorkflowMetadata("wf");
      await ws.publishWorkflow("wf", "v1", { steps });
      await ws.setWorkflowOwner("wf", "alice-1");
      await ws.setWorkflowRunCap("wf", 2.5);
      assert.equal((await meta())?.owner, "alice-1");
      assert.equal((await meta())?.maxRunCostUsd, 2.5);

      await ws.publishWorkflow("wf", "v2", { steps, params: { greeting: "other" } });
      assert.equal((await meta())?.owner, "alice-1", "survives a publish");
      assert.equal((await meta())?.maxRunCostUsd, 2.5);

      await ws.setWorkflowOwner("wf", null);
      await ws.setWorkflowRunCap("wf", null);
      assert.equal((await meta())?.owner, undefined);
      assert.equal((await meta())?.maxRunCostUsd, undefined);
    });

    it("the run cap a package ships rides on the active version's upstream; the list says it beside an admin's", async () => {
      const upstream = { package: "acme/mail", version: "1.0.0", digest: "d1", source: { ref: "file:/tmp/acme-mail" }, secrets: [], maxRunCostUsd: 1 };
      await ws.publishWorkflow("wf", "v1", { steps }, undefined, undefined, undefined, { upstream, source: "install" });
      await ws.publishWorkflow("other", "v1", { steps });
      const listed = async (name: string) => (await ws.listWorkflows()).find((w) => w.name === name)!;
      assert.equal((await ws.getWorkflowMetadata("wf"))!.versions["v1"]?.upstream?.maxRunCostUsd, 1);
      assert.deepEqual([(await listed("wf")).maxRunCostUsd, (await listed("wf")).packageMaxRunCostUsd], [undefined, 1]);
      assert.equal((await listed("other")).packageMaxRunCostUsd, undefined);
      await ws.setWorkflowRunCap("wf", 5);
      assert.deepEqual([(await listed("wf")).maxRunCostUsd, (await listed("wf")).packageMaxRunCostUsd], [5, 1]);
    });

    it("disabled is workflow-level metadata: set, survives a publish, clears", async () => {
      await ws.publishWorkflow("wf", "v1", { steps });
      assert.equal((await ws.getWorkflowMetadata("wf"))?.disabled, undefined);
      await ws.setWorkflowDisabled("wf", true);
      assert.equal((await ws.getWorkflowMetadata("wf"))?.disabled, true);
      assert.equal((await ws.listWorkflows()).find((w) => w.name === "wf")?.disabled, true);
      await ws.publishWorkflow("wf", "v2", { steps, params: { greeting: "other" } });
      assert.equal((await ws.getWorkflowMetadata("wf"))?.disabled, true, "survives a publish");
      await ws.setWorkflowDisabled("wf", false);
      assert.equal((await ws.getWorkflowMetadata("wf"))?.disabled, undefined);
      await assert.rejects(() => ws.setWorkflowDisabled("missing", true), /not found/);
    });

    it("reactivateKnown: false keeps a workspace edit active across a reseed", async () => {
      await ws.publishWorkflow("wf", "v1", { steps, params: { greeting: "old" } });
      const seed = await ws.getWorkflowSource("wf", "v1");
      const edit = await ws.publishWorkflowByContent("wf", seed.replace("old", "new")); // UI edit → v2
      // Reseeding the UNCHANGED template must not demote the edit …
      const reseed = await ws.publishWorkflowByContent("wf", seed, undefined, "cat", "seed", {
        reactivateKnown: false,
      });
      assert.equal(reseed.changed, false);
      assert.equal(reseed.version, "v1");
      const meta = await ws.getWorkflowMetadata("wf");
      assert.equal(meta?.active, edit.version);
      assert.equal(meta?.category, "cat", "category is still reconciled on the no-op path");
      // … but a CHANGED template (never-seen hash) still publishes + activates.
      const updated = await ws.publishWorkflowByContent(
        "wf",
        seed.replace("old", "newer"),
        undefined,
        undefined,
        undefined,
        { reactivateKnown: false },
      );
      assert.equal(updated.changed, true);
      assert.equal((await ws.getWorkflowMetadata("wf"))?.active, updated.version);
      // Default (author) behavior is unchanged: known content re-activates.
      const back = await ws.publishWorkflowByContent("wf", seed);
      assert.equal(back.changed, true);
      assert.equal((await ws.getWorkflowMetadata("wf"))?.active, "v1");
    });

    it("records which door wrote each version, and who", async () => {
      await ws.createWorkflow("wf", { steps, params: { greeting: "old" } }, undefined, undefined, undefined, { source: "seed" });
      const seed = await ws.getWorkflowSource("wf", "v1");
      const edit = seed.replace("old", "new");
      await ws.publishWorkflowByContent("wf", edit, undefined, undefined, undefined, { source: "ui", actor: "alice" });
      await ws.setParam("wf", "greeting", "promoted", "bob");
      await ws.publishWorkflow("wf", "v4", { steps, params: { greeting: "plain" } });
      const v = (await ws.getWorkflowMetadata("wf"))!.versions;
      assert.equal(v["v1"]?.source, "seed");
      assert.equal(v["v1"]?.actor, undefined);
      assert.equal(v["v2"]?.source, "ui");
      assert.equal(v["v2"]?.actor, "alice");
      assert.equal(v["v3"]?.source, "promote");
      assert.equal(v["v3"]?.actor, "bob");
      assert.equal(v["v4"]?.source, undefined, "a publish that names no door records none");
    });

    it("records builderModel per version, mirrors the active version on listWorkflows, and backfills pre-existing workflows as unknown", async () => {
      // Pre-existing workflows without a builderModel (created before tracking existed).
      await ws.createWorkflow("legacy", { steps, params: { greeting: "v1" } }, undefined, undefined, undefined, { source: "agent", actor: "ada" });
      const legacyV1 = await ws.getWorkflowSource("legacy", "v1");
      await ws.publishWorkflowByContent("legacy", legacyV1.replace("v1", "v2"), undefined, undefined, undefined, { source: "builder", actor: "ada" });
      // A workflow that already has a recorded builderModel before backfill runs.
      await ws.createWorkflow("already-tagged", { steps, params: { greeting: "tagged" } }, undefined, undefined, undefined, {
        source: "agent",
        builderModel: "anthropic/claude-sonnet-5-5",
      });

      const first = await ws.backfillWorkflowBuilderModels?.();
      assert.equal(first?.status, "done");
      assert.equal(first?.workflows, 1);
      assert.equal(first?.versions, 2);

      const legacyMeta = (await ws.getWorkflowMetadata("legacy"))!;
      assert.equal(legacyMeta.versions["v1"]?.builderModel, "unknown");
      assert.equal(legacyMeta.versions["v2"]?.builderModel, "unknown");
      assert.equal((await ws.listWorkflows()).find((w) => w.name === "legacy")?.builderModel, "unknown");
      assert.equal((await ws.getWorkflowMetadata("already-tagged"))!.versions["v1"]?.builderModel, "anthropic/claude-sonnet-5-5");

      // Second backfill is a no-op and never touches post-migration publishes.
      const tinkerUsage = { inputTokens: 1200, cacheReadTokens: 4500, cacheWriteTokens: 800, outputTokens: 350, totalTokens: 6850 };
      await ws.publishWorkflowByContent("legacy", legacyV1.replace("v1", "v3"), undefined, undefined, undefined, {
        source: "agent",
        builderModel: "tinker/Qwen/Qwen4-35B-A3B",
        builderReasoning: "high",
      });
      await ws.setWorkflowVersionBuildMetrics?.("legacy", "v3", { costUsd: 0.0125, usage: tinkerUsage });
      await ws.createWorkflow("manual-after", { steps, params: { greeting: "hand" } }, undefined, undefined, undefined, { source: "ui" });
      const second = await ws.backfillWorkflowBuilderModels?.();
      assert.deepEqual(second, { status: "already_done", workflows: 0, versions: 0 });
      assert.equal((await ws.getWorkflowMetadata("manual-after"))!.versions["v1"]?.builderModel, undefined);

      // Active version switches update the listed builder metadata (including rollback).
      const activeV3 = (await ws.listWorkflows()).find((w) => w.name === "legacy");
      assert.equal(activeV3?.builderModel, "tinker/Qwen/Qwen4-35B-A3B");
      assert.equal(activeV3?.builderReasoning, "high");
      assert.equal(activeV3?.builderCostUsd, 0.0125);
      assert.deepEqual(activeV3?.builderUsage, tinkerUsage);
      const v3Meta = (await ws.getWorkflowMetadata("legacy"))!.versions["v3"]!;
      assert.equal(v3Meta.builderReasoning, "high");
      assert.equal(v3Meta.builderCostUsd, 0.0125);
      assert.deepEqual(v3Meta.builderUsage, tinkerUsage);

      await ws.setActiveVersion("legacy", "v1");
      const rolledBack = (await ws.listWorkflows()).find((w) => w.name === "legacy");
      assert.equal(rolledBack?.builderModel, "unknown");
      assert.equal(rolledBack?.builderReasoning, undefined);
      assert.equal(rolledBack?.builderCostUsd, undefined);
      assert.equal(rolledBack?.builderUsage, undefined);

      // Re-publishing identical content under a different model keeps the original version's builder metadata.
      await ws.publishWorkflowByContent("legacy", legacyV1.replace("v1", "v3"), undefined, undefined, undefined, {
        source: "agent",
        builderModel: "google/gemini-4-neon",
        builderReasoning: "low",
      });
      const v3Kept = (await ws.getWorkflowMetadata("legacy"))!.versions["v3"]!;
      assert.equal(v3Kept.builderModel, "tinker/Qwen/Qwen4-35B-A3B");
      assert.equal(v3Kept.builderReasoning, "high");
      assert.equal(v3Kept.builderCostUsd, 0.0125);
      assert.deepEqual(v3Kept.builderUsage, tinkerUsage);
    });

    it("a seed's publish of known content fills in a door its version never recorded; no publish of it changes one, or says who made it", async () => {
      // A version written before its door was recorded (a workflow before
      // 2026-10-06, a step before 2026-10-26) reads like one published with
      // none named: a seeder whose template never changed since must still
      // reach the record (buildPackage leaves a seed's item out).
      await ws.createWorkflow("old", { steps, params: { greeting: "seeded" } });
      const seed = await ws.getWorkflowSource("old", "v1");
      await ws.publishWorkflowByContent("old", seed.replace("seeded", "forked")); // an edit, active, no door either
      const reseed = await ws.publishWorkflowByContent("old", seed, undefined, undefined, undefined, {
        reactivateKnown: false,
        source: "seed",
        actor: "boot",
      });
      assert.deepEqual(reseed, { version: "v1", changed: false });
      let wf = (await ws.getWorkflowMetadata("old"))!;
      assert.equal(wf.active, "v2", "the edit stays active");
      assert.equal(wf.versions["v1"]?.source, "seed");
      assert.equal(wf.versions["v1"]?.actor, undefined, "who sent it again did not make it");
      assert.equal(wf.versions["v2"]?.source, undefined, "only the version whose content was published");
      await ws.publishWorkflowByContent("old", seed, undefined, undefined, undefined, { source: "ui", actor: "alice" });
      wf = (await ws.getWorkflowMetadata("old"))!;
      assert.equal(wf.active, "v1", "known content re-activates as before");
      assert.equal(wf.versions["v1"]?.source, "seed", "a recorded door never changes");
      assert.equal(wf.versions["v1"]?.actor, undefined);
      // An agent that sends a version's exact content back is not its author, whatever it lacks.
      await ws.publishWorkflowByContent("old", seed.replace("seeded", "forked"), undefined, undefined, undefined, { source: "agent", actor: "alice", job: "j1", runId: "r1" });
      const { source, actor, job, runId } = (await ws.getWorkflowMetadata("old"))!.versions["v2"]!;
      assert.deepEqual([source, actor, job, runId], [undefined, undefined, undefined, undefined]);

      await ws.publishStep("old/step", STEP_SRC("old/step", "one"));
      await ws.publishStep("old/step", STEP_SRC("old/step", "two"));
      const again = await ws.publishStep("old/step", STEP_SRC("old/step", "one"), "one", "lab-seed", {
        reactivateKnown: false,
        source: "seed",
      });
      assert.deepEqual(again, { version: "v1", changed: false });
      let step = (await ws.getStepMetadata("old/step"))!;
      assert.equal(step.active, "v2");
      assert.equal(step.versions["v1"]?.source, "seed");
      assert.equal(step.versions["v1"]?.actor, undefined, "no actor named, none made up");
      assert.equal(step.versions["v2"]?.source, undefined);
      await ws.publishStep("old/step", STEP_SRC("old/step", "one"), undefined, undefined, { source: "install", actor: "alice" });
      step = (await ws.getStepMetadata("old/step"))!;
      assert.equal(step.active, "v1");
      assert.equal(step.versions["v1"]?.source, "seed", "a recorded door never changes");
      assert.equal(step.versions["v1"]?.actor, undefined, "nor gains an actor beside it");
      await ws.publishStep("old/step", STEP_SRC("old/step", "two"), undefined, undefined, { source: "agent", actor: "alice", job: "j1", runId: "r1" });
      const two = (await ws.getStepMetadata("old/step"))!.versions["v2"]!;
      assert.deepEqual([two.source, two.actor, two.job, two.runId], [undefined, undefined, undefined, undefined]);
    });

    it("createWorkflow allocates a fresh name/version and returns it", async () => {
      const a = await ws.createWorkflow("made", { steps });
      const b = await ws.createWorkflow("made", { steps });
      assert.equal(a.name, "made");
      assert.notEqual(b.name, a.name, "a second create under the same name is renamed, not clobbered");
    });

    it("publishStep reactivateKnown: false keeps a workspace edit active across a reseed", async () => {
      const v1 = await ws.publishStep("kept", STEP_SRC("kept", "one"), "one", "seed");
      const edit = await ws.publishStep("kept", STEP_SRC("kept", "two"), "two"); // UI edit → v2
      const reseed = await ws.publishStep("kept", STEP_SRC("kept", "one"), "one", "seed", {
        reactivateKnown: false,
      });
      assert.equal(reseed.changed, false);
      assert.equal(reseed.version, v1.version);
      assert.equal((await ws.listStepVersions("kept")).active, edit.version);
      assert.ok(
        (await ws.getStepSource("kept"))?.code.includes("two"),
        "the materialized (loadable) source is still the edit",
      );
      const updated = await ws.publishStep("kept", STEP_SRC("kept", "three"), "three", "seed", {
        reactivateKnown: false,
      });
      assert.equal(updated.changed, true);
      assert.equal((await ws.listStepVersions("kept")).active, updated.version);
      const back = await ws.publishStep("kept", STEP_SRC("kept", "one"));
      assert.equal(back.changed, true);
      assert.equal((await ws.listStepVersions("kept")).active, v1.version);
    });

    it("every workflow's and step's metadata in one read, each as its own read gives it", async () => {
      const upstream = { package: "acme/kit", version: "1.0.0", digest: "sha256:abc", source: { ref: "file:/kit" }, secrets: [] };
      await ws.publishWorkflow("acme/kit/flow", "v1", { steps }, "first", "exp", "acme", { upstream, source: "install", actor: "alice" });
      await ws.publishWorkflow("acme/kit/flow", "v2", { steps, params: { greeting: "other" } });
      await ws.publishWorkflow("plain", "v1", { steps });
      await ws.publishStep("acme/kit/do", STEP_SRC("acme/kit/do", "one"), "one", "acme", { upstream, source: "install" });
      await ws.publishStep("acme/kit/_help", STEP_SRC("acme/kit/_help", "help"), undefined, undefined, { upstream, source: "install" });
      await ws.publishStep("acme/kit/do", STEP_SRC("acme/kit/do", "two"), "two");
      const workflows = await ws.listWorkflowMetadata();
      assert.deepEqual(Object.keys(workflows).sort(), ["acme/kit/flow", "plain"]);
      for (const name of Object.keys(workflows)) assert.deepEqual(workflows[name], await ws.getWorkflowMetadata(name));
      assert.deepEqual(workflows["acme/kit/flow"]?.versions["v1"]?.upstream, upstream);
      const stepsMeta = await ws.listStepMetadata();
      assert.deepEqual(Object.keys(stepsMeta).sort(), ["acme/kit/_help", "acme/kit/do"], "helpers included");
      for (const type of Object.keys(stepsMeta)) assert.deepEqual(stepsMeta[type], await ws.getStepMetadata(type));
      await ws.deleteWorkflow("plain");
      await ws.deleteStep("acme/kit/_help");
      assert.deepEqual(Object.keys(await ws.listWorkflowMetadata()), ["acme/kit/flow"]);
      assert.deepEqual(Object.keys(await ws.listStepMetadata()), ["acme/kit/do"]);
    });

    it("listWorkflowSources: every workflow's active version and its YAML, as getWorkflowSource gives each", async () => {
      await ws.publishWorkflow("one", "v1", { steps });
      await ws.publishWorkflow("one", "v2", "name: one\ndescription: second\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\n");
      await ws.publishWorkflow("two", "v1", { steps });
      await ws.publishWorkflow("gone", "v1", { steps });
      await ws.deleteWorkflow("gone");
      await ws.setActiveVersion("one", "v1");
      assert.deepEqual(await ws.listWorkflowSources(), {
        one: { version: "v1", yaml: await ws.getWorkflowSource("one", "v1") },
        two: { version: "v1", yaml: await ws.getWorkflowSource("two", "v1") },
      });
    });

    it("stepsStamp, where a store has one: the same while no step changes, another for each change a registry depends on", async (t) => {
      if (!ws.stepsStamp) return t.skip("this store's registry is built each time");
      const seen = new Set<string>([await ws.stepsStamp()]);
      const moved = async (what: string) => {
        const s = await ws.stepsStamp!();
        assert.ok(!seen.has(s), `${what} is a new stamp`);
        assert.equal(await ws.stepsStamp!(), s, "and the same when asked again");
        seen.add(s);
      };
      const src = STEP_SRC("my-step", "one");
      const upstream = { package: "acme/kit", version: "1.0.0", digest: `sha256:${"a".repeat(64)}`, source: { ref: "file:/x" }, secrets: [] };
      await ws.publishStep("my-step", src);
      await moved("a step");
      await ws.publishStep("_help", "export const x = 1;\n");
      await moved("a helper");
      await ws.publishStep("my-step", STEP_SRC("my-step", "two"));
      await moved("a new version");
      await ws.publishStep("my-step", STEP_SRC("my-step", "three"), undefined, undefined, { upstream });
      await moved("a package's version");
      // The same content, now the package's with a secret it may read: another fence.
      await ws.publishStep("my-step", STEP_SRC("my-step", "three"), undefined, undefined, { upstream: { ...upstream, secrets: ["K"] }, stamp: true });
      await moved("another fence on the same content");
      await ws.publishWorkflow("flow", "v1", { steps });
      assert.ok(seen.has(await ws.stepsStamp()), "a workflow is no step");
      await ws.deleteStep("_help");
      await moved("a deleted helper");
      // Deleted and published again, the same code active: its labels name other versions now.
      await ws.deleteStep("my-step");
      await ws.publishStep("my-step", STEP_SRC("my-step", "four"));
      await ws.publishStep("my-step", STEP_SRC("my-step", "three"), undefined, undefined, { upstream: { ...upstream, secrets: ["K"] } });
      await moved("the same active code after a delete");
    });

    it("step publish → list → versions → source → active switching → delete", async () => {
      const v1 = await ws.publishStep("my-step", STEP_SRC("my-step", "one"), "one", "svc");
      const again = await ws.publishStep("my-step", STEP_SRC("my-step", "one"), "one", "svc");
      assert.equal(again.changed, false, "same source → no new version");
      const v2 = await ws.publishStep("my-step", STEP_SRC("my-step", "two"), "two", "svc");
      assert.equal(v2.changed, true);
      assert.deepEqual(
        (await ws.listSteps()).map((s) => [s.type, s.description, s.publisher]),
        [["my-step", "two", "svc"]],
      );
      assert.deepEqual(await ws.listSteps({ publisher: "other" }), []);
      const versions = await ws.listStepVersions("my-step");
      assert.equal(versions.active, v2.version);
      assert.deepEqual(new Set(versions.versions), new Set([v1.version, v2.version]));
      assert.ok((await ws.getStepVersionSource("my-step", v1.version)).includes('"one"'));
      // A pin (`my-step@v1`) loads the archived version as a file + its hash.
      const pinned = await ws.materializeStepVersion("my-step", v1.version);
      assert.equal(pinned.hash, contentHash(STEP_SRC("my-step", "one")));
      assert.ok((await readFile(pinned.path, "utf-8")).includes('"one"'));
      await assert.rejects(ws.materializeStepVersion("my-step", "v99"), /not found/);
      // Active step hashes follow the active pointer (run.start.stepHashes).
      const h2 = (await ws.getActiveStepHashes())["my-step"];
      assert.equal(h2, contentHash(STEP_SRC("my-step", "two")));
      await ws.setActiveStepVersion("my-step", v1.version);
      assert.equal((await ws.listStepVersions("my-step")).active, v1.version);
      assert.deepEqual(await ws.getActiveStepHashes(), { "my-step": contentHash(STEP_SRC("my-step", "one")) });
      // Every active source in one read, helpers included: what `getStepSource` says of each.
      await ws.publishStep("_help", "export const x = 1;\n");
      const one = STEP_SRC("my-step", "one");
      assert.deepEqual(await ws.listStepSources(), {
        "my-step": { hash: contentHash(one), code: one },
        _help: { hash: contentHash("export const x = 1;\n"), code: "export const x = 1;\n" },
      });
      await ws.deleteStep("_help");
      assert.equal((await ws.getStepSource("my-step"))?.code.includes('"one"'), true);
      assert.equal(await ws.deleteStep("my-step"), true);
      assert.equal(await ws.deleteStep("my-step"), false);
      assert.deepEqual(await ws.listSteps(), []);
      assert.deepEqual(await ws.getActiveStepHashes(), {});
    });


    // ── Apps (plans/apps.md §1.3): the pointers ──

    it("app publish → list → get → versions → active switching → delete; the files are the caller's", async () => {
      await ws.publishWorkflow("wf", "v1", { steps });
      const one = APP("One", ["wf"]);
      const two = APP("Two");
      const v1 = await ws.publishApp("hvac", "h1", one, { publisher: "ai", actor: "alice" });
      assert.deepEqual(v1, { version: "v1", changed: true });
      assert.deepEqual(await ws.publishApp("hvac", "h1", one), { version: "v1", changed: false }, "same tree → no new version");
      const v2 = await ws.publishApp("hvac", "h2", two);
      assert.deepEqual(v2, { version: "v2", changed: true });

      const list = await ws.listApps();
      assert.deepEqual(
        list.map((a) => [a.name, a.activeVersion, a.versions, a.title, a.grants.workflows, a.publisher, a.owner]),
        [["hvac", "v2", ["v1", "v2"], "Two", [], "ai", "alice"]],
      );
      const got = (await ws.getApp("hvac"))!;
      assert.equal(got.version, "v2");
      assert.equal(got.hash, "h2");
      assert.deepEqual(got.manifest, two);
      assert.equal(got.active, "v2");
      assert.deepEqual(Object.keys(got.versions), ["v1", "v2"]);
      assert.equal(got.versions["v1"]?.hash, "h1");
      assert.equal("manifest" in got.versions["v1"]!, false, "the version list carries no manifests");
      assert.equal(got.owner, "alice");
      assert.equal(got.publisher, "ai");
      const old = (await ws.getApp("hvac", "v1"))!;
      assert.equal(old.hash, "h1");
      assert.deepEqual(old.manifest, one);
      assert.equal(await ws.getApp("nope"), null);
      assert.equal(await ws.getApp("hvac", "v9"), null);

      // The version's directory: a path, named consistently, never a copy.
      const dir1 = await ws.materializeAppVersion("hvac", "v1");
      assert.equal(dir1.hash, "h1");
      assert.equal(typeof dir1.path, "string");
      assert.deepEqual(await ws.materializeAppVersion("hvac", "v1"), dir1, "stable");
      assert.notEqual((await ws.materializeAppVersion("hvac", "v2")).path, dir1.path);
      assert.ok(dir1.path.endsWith(join("hvac", "v1")), dir1.path);
      await assert.rejects(ws.materializeAppVersion("hvac", "v9"), /not found/);
      await assert.rejects(ws.materializeAppVersion("nope", "v1"), /not found/);

      await ws.setActiveAppVersion("hvac", "v1");
      assert.equal((await ws.getApp("hvac"))?.version, "v1");
      assert.equal((await ws.listApps())[0]?.title, "One", "the listing follows the active version's manifest");
      await assert.rejects(ws.setActiveAppVersion("hvac", "v99"), /not found/);
      await assert.rejects(ws.setActiveAppVersion("nope", "v1"), /not found/);

      assert.equal(await ws.deleteApp("hvac"), true);
      assert.equal(await ws.deleteApp("hvac"), false);
      assert.deepEqual(await ws.listApps(), []);
      assert.equal(await ws.getApp("hvac"), null);
      // The name starts over, with nothing of the old one riding along.
      assert.deepEqual(await ws.publishApp("hvac", "h3", two), { version: "v1", changed: true });
      const fresh = (await ws.getApp("hvac"))!;
      assert.deepEqual(Object.keys(fresh.versions), ["v1"]);
      assert.equal(fresh.owner, undefined);
      assert.equal(fresh.publisher, undefined);
    });

    it("setAppPinned: the record's flag — listed and read back, kept by a publish and a rollback, cleared by unpin and by a delete", async () => {
      await ws.publishApp("tabbed", "p1", APP("One"));
      await ws.publishApp("plain", "q1", APP("Plain"));
      assert.equal((await ws.listApps()).some((a) => "pinned" in a), false, "absent until pinned");
      await ws.setAppPinned("tabbed", true);
      await ws.setAppPinned("tabbed", true);
      const listed = await ws.listApps();
      assert.deepEqual(listed.map((a) => [a.name, a.pinned]), [["plain", undefined], ["tabbed", true]]);
      assert.equal((await ws.getApp("tabbed"))?.pinned, true);
      await ws.publishApp("tabbed", "p2", APP("Two"));
      await ws.publishApp("tabbed", "p1", APP("One"));
      await ws.setActiveAppVersion("tabbed", "v2");
      assert.equal((await ws.getApp("tabbed"))?.pinned, true, "a publish, a re-activation and a rollback keep it");
      assert.equal((await ws.getApp("tabbed", "v1"))?.pinned, true, "the record's, whichever version is read");
      await ws.setAppPinned("tabbed", false);
      await ws.setAppPinned("tabbed", false);
      assert.equal((await ws.getApp("tabbed"))?.pinned, undefined);
      await ws.setAppPinned("tabbed", true);
      assert.equal(await ws.deleteApp("tabbed"), true);
      await ws.publishApp("tabbed", "p3", APP("Three"));
      assert.equal((await ws.getApp("tabbed"))?.pinned, undefined, "the name starts over unpinned");
      await assert.rejects(ws.setAppPinned("nope", true), /not found/);
    });

    it("setAppUsageWeek: the app's last seven days in a sentence — listed and read back, kept by a publish, cleared by null and by a delete", async () => {
      await ws.publishApp("used", "u1", APP("One"));
      assert.equal((await ws.listApps()).some((a) => "usageWeek" in a), false, "absent until used");
      await ws.setAppUsageWeek!("used", "2 people on 1 of the last 7 days");
      await ws.setAppUsageWeek!("used", "3 people on 2 of the last 7 days");
      assert.equal((await ws.listApps()).find((a) => a.name === "used")?.usageWeek, "3 people on 2 of the last 7 days");
      await ws.publishApp("used", "u2", APP("Two"));
      await ws.setAppPinned("used", true);
      assert.equal((await ws.getApp("used"))?.usageWeek, "3 people on 2 of the last 7 days", "the record's, whatever is published");
      await ws.setAppUsageWeek!("used", null);
      await ws.setAppUsageWeek!("used", null);
      assert.equal((await ws.getApp("used"))?.usageWeek, undefined);
      assert.equal((await ws.getApp("used"))?.pinned, true, "and nothing else of the record");
      await ws.setAppUsageWeek!("used", "1 person on 1 of the last 7 days");
      assert.equal(await ws.deleteApp("used"), true);
      await ws.publishApp("used", "u3", APP("Three"));
      assert.equal((await ws.getApp("used"))?.usageWeek, undefined, "the name starts over unused");
      await assert.rejects(ws.setAppUsageWeek!("nope", "x"), /not found/);
    });

    it("releases (plans/app-releases.md §1): a release holds the app, a publish is then a draft, setAppLive rolls back or follows latest", async () => {
      await ws.publishApp("held", "rh1", APP("One"));
      await ws.publishApp("held", "rh2", APP("Two"));
      const lock = { workflows: { wf: { version: "v1", hash: "x" } }, steps: { "s/t": { version: "v2", hash: "y" } }, floating: ["a"] };
      const r1 = await ws.addAppRelease("held", { version: "v1", lock, by: "alice" });
      assert.deepEqual([r1.id, r1.version, r1.by, typeof r1.createdAt], ["r1", "v1", "alice", "string"]);
      let rec = (await ws.getApp("held"))!;
      assert.deepEqual([rec.version, rec.active, rec.live], ["v1", "v1", "r1"]);
      assert.deepEqual(rec.releases?.[0]?.lock, lock, "the lock read back as written");
      assert.equal((await ws.listApps()).find((a) => a.name === "held")?.live, "r1");

      // Held: a new tree is a draft, a known one re-activates nothing.
      assert.deepEqual(await ws.publishApp("held", "rh3", APP("Three")), { version: "v3", changed: true });
      assert.deepEqual(await ws.publishApp("held", "rh2", APP("Two")), { version: "v2", changed: false });
      rec = (await ws.getApp("held"))!;
      assert.deepEqual([rec.active, rec.live, Object.keys(rec.versions)], ["v1", "r1", ["v1", "v2", "v3"]]);
      assert.equal((await ws.listApps()).find((a) => a.name === "held")?.title, "One", "the listing follows the live page");

      // Promote the draft, roll back to r1 (adding nothing), follow latest.
      assert.equal((await ws.addAppRelease("held", { version: "v3", lock: { workflows: {}, steps: {} } })).id, "r2");
      assert.equal((await ws.getApp("held"))?.active, "v3");
      await ws.setAppLive("held", "r1");
      rec = (await ws.getApp("held"))!;
      assert.deepEqual([rec.active, rec.live, rec.releases?.map((r) => r.id)], ["v1", "r1", ["r1", "r2"]]);
      await ws.setAppLive("held", null);
      rec = (await ws.getApp("held"))!;
      assert.deepEqual([rec.active, rec.live, rec.releases?.length], ["v3", undefined, 2], "the newest version, the releases kept");
      await ws.publishApp("held", "rh4", APP("Four"));
      assert.equal((await ws.getApp("held"))?.active, "v4", "following again, a publish is live");

      // Moving the pointer by hand lets go of the release.
      await ws.addAppRelease("held", { version: "v2", lock });
      await ws.setActiveAppVersion("held", "v4");
      rec = (await ws.getApp("held"))!;
      assert.deepEqual([rec.active, rec.live, rec.releases?.length], ["v4", undefined, 3]);

      await assert.rejects(ws.addAppRelease("held", { version: "v9", lock }), /not found/);
      await assert.rejects(ws.addAppRelease("nope", { version: "v1", lock }), /not found/);
      await assert.rejects(ws.setAppLive("held", "r9"), /not found/);
      await assert.rejects(ws.setAppLive("nope", null), /not found/);

      await ws.setAppLive("held", "r3");
      assert.equal(await ws.deleteApp("held"), true);
      await ws.publishApp("held", "rh5", APP("Five"));
      rec = (await ws.getApp("held"))!;
      assert.deepEqual([rec.live, rec.releases], [undefined, undefined], "the name starts over with no releases");
    });

    it("publishApp: reactivateKnown, the publisher and owner stamps, and upstream carried forward", async () => {
      const seed = APP("Seed");
      const edit = APP("Edit");
      const first = await ws.publishApp("kept", "s1", seed, { publisher: "seed" });
      const edited = await ws.publishApp("kept", "e1", edit, { actor: "bob" });
      // Reseeding the unchanged template leaves the edit active …
      assert.deepEqual(await ws.publishApp("kept", "s1", seed, { publisher: "seed", reactivateKnown: false }), { version: first.version, changed: false });
      assert.equal((await ws.getApp("kept"))?.version, edited.version);
      // … a known tree re-activates by default …
      assert.deepEqual(await ws.publishApp("kept", "s1", seed), { version: first.version, changed: true });
      assert.equal((await ws.getApp("kept"))?.version, first.version);
      // … and the stamps: the publisher follows the publish, the owner is the first actor seen.
      const rec = (await ws.getApp("kept"))!;
      assert.equal(rec.publisher, "seed");
      assert.equal(rec.owner, "bob");
      await ws.publishApp("kept", "s1", seed, { actor: "carol" });
      assert.equal((await ws.getApp("kept"))?.owner, "bob", "the owner is not re-stamped");

      // Upstream (marketplace.md §3) rides on a version and is carried forward over the name.
      const upstream = { package: "acme/hvac", version: "1.2.0", digest: "abc", source: { ref: "file:/tmp/acme-hvac" }, secrets: [] };
      const installed = await ws.publishApp("kept", "u1", APP("Installed"), { upstream, source: "seed" });
      assert.deepEqual((await ws.getApp("kept"))?.upstream, upstream);
      assert.equal((await ws.getApp("kept"))?.versions[installed.version]?.source, "seed");
      await ws.publishApp("kept", "u2", APP("Forked"), { actor: "bob", source: "ui" });
      const fork = (await ws.getApp("kept"))!;
      assert.deepEqual(fork.upstream, upstream, "a publish over the name carries the active version's upstream forward");
      assert.equal(fork.versions[fork.version]?.actor, "bob");
      assert.equal(fork.versions[fork.version]?.source, "ui");
      await ws.publishApp("kept", "u3", APP("Cut loose"), { upstream: null });
      assert.equal((await ws.getApp("kept"))?.upstream, undefined, "null clears it");
      assert.equal((await ws.getApp("kept", first.version))?.upstream, undefined, "an older version keeps its own (none)");
    });

    it("upstream on workflow and step versions (marketplace.md §3): recorded, carried forward over the name, cleared by null", async () => {
      const upstream = { package: "acme/linear", version: "1.4.0", digest: "d1", source: { ref: "file:/tmp/acme-linear" }, secrets: ["LINEAR_API_KEY"] };
      // Workflows: every publish over the name carries the active version's forward — an edit, a promote.
      await ws.publishWorkflow("wf", "v1", { steps, params: { greeting: "one" } }, undefined, undefined, undefined, { upstream, source: "install" });
      let meta = (await ws.getWorkflowMetadata("wf"))!;
      assert.deepEqual(meta.versions["v1"]?.upstream, upstream);
      assert.equal(meta.versions["v1"]?.source, "install");
      const src = await ws.getWorkflowSource("wf", "v1");
      const edit = await ws.publishWorkflowByContent("wf", src.replace("one", "two"), undefined, undefined, undefined, { source: "ui" });
      const promoted = await ws.setParam("wf", "greeting", "three");
      meta = (await ws.getWorkflowMetadata("wf"))!;
      assert.deepEqual(meta.versions[edit.version]?.upstream, upstream, "an edit of an installed workflow is a fork that still knows its base");
      assert.deepEqual(meta.versions[promoted.version]?.upstream, upstream, "so is a promote");
      const cut = await ws.publishWorkflowByContent("wf", src.replace("one", "four"), undefined, undefined, undefined, { upstream: null });
      meta = (await ws.getWorkflowMetadata("wf"))!;
      assert.equal(meta.versions[cut.version]?.upstream, undefined, "null clears it");
      assert.deepEqual(meta.versions["v1"]?.upstream, upstream, "an older version keeps its own");
      await ws.publishWorkflow("plain", "v1", { steps });
      assert.equal((await ws.getWorkflowMetadata("plain"))!.versions["v1"]?.upstream, undefined, "a name nothing installed records none");

      // Steps: the same, read back through getStepMetadata.
      const type = "acme/linear/fetch";
      const s1 = await ws.publishStep(type, STEP_SRC(type, "one"), "one", undefined, { upstream, source: "install", actor: "alice" });
      const s2 = await ws.publishStep(type, STEP_SRC(type, "two"), "two");
      let info = (await ws.getStepMetadata(type))!;
      assert.equal(info.active, s2.version);
      assert.deepEqual(Object.keys(info.versions), [s1.version, s2.version]);
      assert.deepEqual(info.versions[s1.version]?.upstream, upstream);
      assert.equal(info.versions[s1.version]?.source, "install", "a step version records its door, like a workflow version");
      assert.equal(info.versions[s1.version]?.actor, "alice");
      assert.equal(info.versions[s2.version]?.source, undefined, "a door that says nothing records nothing");
      assert.deepEqual(info.versions[s2.version]?.upstream, upstream, "carried forward");
      assert.equal(info.versions[s2.version]?.hash, contentHash(STEP_SRC(type, "two")));
      assert.deepEqual((await ws.listSteps()).find((s) => s.type === type)?.upstream, upstream, "the listing carries the active version's");
      assert.deepEqual((await ws.materializeStepVersion(type, s1.version)).upstream, upstream, "and so does a pinned version");
      const s3 = await ws.publishStep(type, STEP_SRC(type, "three"), "three", undefined, { upstream: null });
      info = (await ws.getStepMetadata(type))!;
      assert.equal(info.versions[s3.version]?.upstream, undefined, "null clears it");
      assert.equal((await ws.listSteps()).find((s) => s.type === type)?.upstream, undefined);
      assert.equal((await ws.materializeStepVersion(type, s3.version)).upstream, undefined);
      assert.equal(await ws.getStepMetadata("nope"), null);
    });

    it("a stamp publish of known content records its door and upstream on that version, never who made it (app-repos.md §3.3)", async () => {
      const at = (commit: string) => ({ package: "acme/moon", version: "0.1.0", digest: `d-${commit}`, source: { ref: "git+file:///tmp/moon@main" }, secrets: [] });
      const yamlOf = (msg: string) => `name: acme/moon/score\nsteps:\n  - { id: a, type: log, config: { message: ${msg} } }\n`;
      // Installed at commit c1, then forked by the builder.
      await ws.publishWorkflowByContent("acme/moon/score", yamlOf("one"), undefined, undefined, undefined, { upstream: at("c1"), source: "repo" });
      const fork = await ws.publishWorkflowByContent("acme/moon/score", yamlOf("two"), undefined, undefined, undefined, { source: "agent", actor: "ai" });
      // The fork's content committed as c2: stamped in place, no new version.
      const stamped = await ws.publishWorkflowByContent("acme/moon/score", yamlOf("two"), undefined, undefined, undefined, { upstream: at("c2"), source: "repo", actor: "alice", stamp: true });
      assert.deepEqual(stamped, { version: fork.version, changed: false });
      let meta = (await ws.getWorkflowMetadata("acme/moon/score"))!;
      assert.equal(Object.keys(meta.versions).length, 2);
      assert.equal(meta.versions[fork.version]?.source, "repo");
      assert.equal(meta.versions[fork.version]?.actor, "ai", "alice committed what another made");
      assert.deepEqual(meta.versions[fork.version]?.upstream, at("c2"));
      assert.deepEqual(meta.versions["v1"]?.upstream, at("c1"), "an older version keeps its own");
      // Without `stamp`, known content keeps what it recorded.
      await ws.publishWorkflowByContent("acme/moon/score", yamlOf("two"), undefined, undefined, undefined, { upstream: at("c3"), source: "install" });
      meta = (await ws.getWorkflowMetadata("acme/moon/score"))!;
      assert.deepEqual(meta.versions[fork.version]?.upstream, at("c2"));

      const type = "acme/moon/replay";
      await ws.publishStep(type, STEP_SRC(type, "one"), undefined, undefined, { upstream: at("c1"), source: "repo" });
      const s2 = await ws.publishStep(type, STEP_SRC(type, "two"), undefined, undefined, { source: "builder" });
      await ws.publishStep(type, STEP_SRC(type, "two"), undefined, undefined, { upstream: at("c2"), source: "repo", stamp: true });
      let info = (await ws.getStepMetadata(type))!;
      assert.equal(info.versions[s2.version]?.source, "repo");
      assert.deepEqual(info.versions[s2.version]?.upstream, at("c2"));
      // The same release stamped again later (a branch moved back to it): its time moves.
      const later = { ...at("c2"), at: "2026-11-18T12:00:00.000Z" };
      await ws.publishStep(type, STEP_SRC(type, "two"), undefined, undefined, { upstream: later, source: "repo", stamp: true });
      info = (await ws.getStepMetadata(type))!;
      assert.deepEqual([Object.keys(info.versions).length, info.versions[s2.version]?.upstream], [2, later]);

      await ws.publishApp("acme/moon/game", "h1", APP("One"), { upstream: at("c1"), source: "repo" });
      const a2 = await ws.publishApp("acme/moon/game", "h2", APP("Two"), { source: "agent" });
      await ws.publishApp("acme/moon/game", "h2", APP("Two"), { upstream: at("c2"), source: "repo", stamp: true });
      const app = (await ws.getApp("acme/moon/game"))!;
      assert.equal(app.version, a2.version);
      assert.deepEqual(app.upstream, at("c2"));
      assert.equal(app.versions[a2.version]?.source, "repo");
    });

    it("a version records who made it, the person, the job and the run of one publish: the first of its content, until that is deleted", async () => {
      const by = { source: "agent" as const, actor: "alice", job: "j1", runId: "r1" };
      const later = { source: "repo" as const, actor: "cat", job: "j2", runId: "r2" };
      const flow = (msg: string) => `name: made\nsteps:\n  - { id: a, type: log, config: { message: ${msg} } }\n`;
      const kinds = {
        workflow: {
          publish: (n: string, opts?: PublishOptions) => ws.publishWorkflowByContent("made", flow(n), undefined, undefined, undefined, opts),
          versions: async () => (await ws.getWorkflowMetadata("made"))!.versions,
          remove: () => ws.deleteWorkflow("made"),
        },
        step: {
          publish: (n: string, opts?: PublishOptions) => ws.publishStep("made/step", STEP_SRC("made/step", n), undefined, undefined, opts),
          versions: async () => (await ws.getStepMetadata("made/step"))!.versions,
          remove: () => ws.deleteStep("made/step"),
        },
        app: {
          publish: (n: string, opts?: PublishOptions) => ws.publishApp("made-app", `hash-${n}`, APP(n), opts),
          versions: async () => (await ws.getApp("made-app"))!.versions,
          remove: () => ws.deleteApp("made-app"),
        },
      };
      for (const [kind, { publish, versions, remove }] of Object.entries(kinds)) {
        const madeBy = async (v: string) => {
          const { source, actor, job, runId } = (await versions())[v]!;
          return { source, actor, job, runId };
        };
        await publish("one", by);
        assert.deepEqual(await madeBy("v1"), by, kind);
        // No run: neither, and nothing carried over from the active version.
        await publish("two", { source: "ui", actor: "bob" });
        assert.deepEqual(await madeBy("v2"), { source: "ui", actor: "bob", job: undefined, runId: undefined }, kind);
        // Known content is not a new version, stamped or not: its job made it.
        assert.equal((await publish("one", later)).version, "v1", kind);
        assert.deepEqual(await madeBy("v1"), by, kind);
        await publish("one", { ...later, stamp: true });
        assert.deepEqual(await madeBy("v1"), { ...by, source: "repo" }, kind);
        await publish("two", { ...later, stamp: true });
        assert.deepEqual(await madeBy("v2"), { source: "repo", actor: "bob", job: undefined, runId: undefined }, kind);

        // Deleted, then published again: new, and made by whoever did that.
        const upstream = { package: "acme/made", version: "1.0.0", digest: "d1", source: { ref: "file:/tmp/made" }, secrets: [] };
        await remove();
        await publish("one", { ...by, upstream });
        await remove();
        const at = Date.now();
        await publish("one", { source: "ui", actor: "dee" });
        assert.deepEqual(await madeBy("v1"), { source: "ui", actor: "dee", job: undefined, runId: undefined }, kind);
        const again = (await versions())["v1"]!;
        assert.equal(again.upstream, undefined, `${kind}: nor is it the package's`);
        assert.ok(Date.parse(again.createdAt) >= at - 1000, `${kind}: published now, not then`);
        await remove();
        await publish("one");
        assert.deepEqual(await madeBy("v1"), { source: undefined, actor: undefined, job: undefined, runId: undefined }, kind);
        await remove();
        await publish("one", later);
        assert.deepEqual(await madeBy("v1"), later, kind);
      }
    });

    it("known content published under another label is still its first publish's, in every store", async () => {
      const by = { source: "agent" as const, actor: "alice", job: "j1", runId: "r1" };
      const flow = (msg: string) => ({ steps: [{ id: "a", type: "log", config: { message: msg } }] });
      const madeBy = async (v: string) => {
        const { source, actor, job, runId } = (await ws.getWorkflowMetadata("named"))!.versions[v]!;
        return { source, actor, job, runId };
      };
      await ws.publishWorkflow("named", "v1", flow("one"), undefined, undefined, undefined, by);
      await ws.publishWorkflow("named", "v2", flow("two"), undefined, undefined, undefined, { source: "ui", actor: "bob" });
      await ws.publishWorkflow("named", "v3", flow("one"), undefined, undefined, undefined, { source: "ui", actor: "bob" });
      assert.deepEqual(await madeBy("v3"), by, "no job, and another person: neither is on it");
      await ws.publishWorkflow("named", "v4", flow("two"), undefined, undefined, undefined, by);
      assert.deepEqual(await madeBy("v4"), { source: "ui", actor: "bob", job: undefined, runId: undefined }, "nor a job beside the person who made it");
      await ws.publishWorkflow("named", "v5", flow("one"), undefined, undefined, undefined, { source: "repo", actor: "cat", job: "j2", runId: "r2", stamp: true });
      assert.deepEqual(await madeBy("v5"), { ...by, source: "repo" });
    });

    it("a version published as of an earlier time says so (an import's)", async () => {
      const publishedAt = "2026-03-04T05:06:07.000Z";
      await ws.publishWorkflow("dated", "v1", { steps }, undefined, undefined, undefined, { publishedAt });
      await ws.publishStep("dated/step", STEP_SRC("dated/step", "one"), undefined, undefined, { publishedAt });
      await ws.publishApp("dated-app", "h1", APP("One"), { publishedAt });
      const dates = [(await ws.getWorkflowMetadata("dated"))!, (await ws.getStepMetadata("dated/step"))!, (await ws.getApp("dated-app"))!].map((m) => Date.parse(m.versions["v1"]!.createdAt));
      assert.deepEqual(dates, Array(3).fill(Date.parse(publishedAt)));
    });

    it("a version's first use, and the days it was used on, are its own: no publish, new version or move of the active one changes them", async (t) => {
      const b = ws.graph;
      if (!b) return t.skip("kept in a graph alone");
      const flow = (msg: string) => `name: used\nsteps:\n  - { id: a, type: log, config: { message: ${msg} } }\n`;
      const kinds = {
        StrutWorkflowVersion: {
          publish: (n: string, opts?: PublishOptions) => ws.publishWorkflowByContent("used", flow(n), undefined, undefined, undefined, opts),
          activate: (v: string) => ws.setActiveVersion("used", v),
        },
        StrutAppVersion: {
          publish: (n: string, opts?: PublishOptions) => ws.publishApp("used", `hash-${n}`, APP(n), opts),
          activate: (v: string) => ws.setActiveAppVersion("used", v),
        },
      };
      for (const [type, { publish, activate }] of Object.entries(kinds)) {
        const versions = async (): Promise<Array<{ ref: string; kept: unknown[] }>> => (await b.query(`MATCH ${b.dialect.node("v", type, { name: "$name" })} RETURN v.ref_id AS ref, v.version_label AS label, v.first_used_at AS at, v.used_days AS days ORDER BY label`, { name: "used" })).map((r) => ({ ref: r["ref"] as string, kept: [r["label"], r["at"] ?? null, r["days"] ?? null] }));
        await publish("one");
        await b.nodes.update((await versions())[0]!.ref, { set: { first_used_at: 1_796_000_000, used_days: ["2026-11-30", "2026-12-01"] } });
        await publish("two");
        await publish("one", { stamp: true, source: "ui" });
        await activate("v2");
        await activate("v1");
        assert.deepEqual((await versions()).map((v) => v.kept), [["v1", 1_796_000_000, ["2026-11-30", "2026-12-01"]], ["v2", null, null]], type);
      }
    });

    it("an error of a workflow is a node of its own, with all it says, about the workflow, whatever is published after", async (t) => {
      const b = ws.graph;
      if (!b) return t.skip("kept in a graph alone");
      const flow = (msg: string) => `name: breaks\nsteps:\n  - { id: a, type: log, config: { message: ${msg} } }\n`;
      const hash = async (v: string) => (await ws.getWorkflowMetadata("breaks"))!.versions[v]!.hash;
      const { ref_id: job } = await b.nodes.write({ type: "StrutJob", data: { job_id: "breaks-job", title: "The job", started_at: 1 } });
      const publish = (n: string, at: number) => ws.publishWorkflowByContent("breaks", flow(n), undefined, undefined, undefined, { job: "breaks-job", publishedAt: new Date(at * 1000).toISOString() });
      await publish("one", 1_796_000_000);
      const run = async (runId: string, startedAt: number) => noteRun(b, { workflow: "breaks", runId, version: await hash("v1"), success: false, startedAt, failure: { stepType: "http", path: "breaks/a", message: `HTTP 502 from order ${runId}`, at: startedAt + 5 } }, async () => job);
      await run("1", 1_796_000_000);
      await run("2", 1_796_000_100);
      await publish("two", 1_796_000_200);
      for (let day = 0; day < 8; day++) await noteRun(b, { workflow: "breaks", runId: `ok-${day}`, version: await hash("v2"), success: true, startedAt: 1_796_000_200 + day * 86_400 }, async () => job);
      const fields = Object.keys((await b.schemas.schema("Error"))!.attributes).filter((k) => /^(error_|first_|last_|newest_|open_|longest_|caused_|fixed_)|^(title|step_type|log_ref|seen_count)$/.test(k));
      const rows = await b.query(`MATCH ${b.dialect.node("e", "Error")}-[:ABOUT]->${b.dialect.node("w", "StrutWorkflow", { name: "$name" })} RETURN ${b.dialect.project("e", fields)} AS e`, { name: "breaks" });
      assert.equal(rows.length, 1);
      const { error_key, ...e } = rows[0]!["e"] as Record<string, unknown>;
      assert.match(String(error_key), /^[0-9a-f]{32}$/);
      assert.deepEqual(e, {
        title: "HTTP 502 from order <n>",
        error_kind: "run",
        error_place: "workflow:breaks",
        step_type: "http",
        error_message: "HTTP 502 from order <n>",
        error_sample: "breaks/a: HTTP 502 from order 1",
        log_ref: "breaks/1",
        first_seen_at: 1_796_000_005,
        last_seen_at: 1_796_000_105,
        seen_count: 2,
        first_version: "v1",
        last_version: "v1",
        newest_version: "v1",
        open_seen_at: 1_796_000_100,
        longest_gap: 100,
        caused_at: 1_796_000_005,
        fixed_at: 1_796_000_200 + 7 * 86_400,
      });
    });

    it("a new name under an installed package's prefix is refused; the package's own install and an edit of its items are not", async () => {
      const upstream = { package: "acme/linear", version: "1.4.0", digest: "d1", source: { ref: "file:/tmp/acme-linear" }, secrets: [] };
      const yamlOf = (name: string) => `name: ${name}\nsteps:\n  - { id: a, type: log, config: { message: hi } }\n`;
      // Nothing installed: a local name under the prefix is anyone's.
      await ws.publishWorkflow("acme/linear/early", "v1", { steps });
      await ws.deleteWorkflow("acme/linear/early");
      // The install itself adds names, steps and workflows alike.
      await ws.publishStep("acme/linear/fetch", STEP_SRC("acme/linear/fetch", "one"), undefined, undefined, { upstream, source: "install" });
      await ws.publishWorkflowByContent("acme/linear/sync", yamlOf("acme/linear/sync"), undefined, undefined, undefined, { upstream, source: "install" });
      await ws.publishWorkflowByContent("acme/linear/push", yamlOf("acme/linear/push"), undefined, undefined, undefined, { upstream, source: "install" });
      // An edit of an installed item is a fork: allowed, over every door.
      await ws.publishStep("acme/linear/fetch", STEP_SRC("acme/linear/fetch", "fork"));
      await ws.publishWorkflow("acme/linear/sync", "v2", { steps, params: { forked: true } });
      await ws.publishWorkflowByContent("acme/linear/push", yamlOf("acme/linear/push").replace("hi", "fork"));
      // A new name beside them is not, whatever the door — and not under another package's upstream either.
      const refused = /package_conflict: acme\/linear\/mine is under acme\/linear, an installed package/;
      await assert.rejects(ws.publishStep("acme/linear/mine", STEP_SRC("acme/linear/mine", "x")), refused);
      await assert.rejects(ws.publishStep("acme/linear/_mine", STEP_SRC("acme/linear/_mine", "x")), /package_conflict: acme\/linear\/_mine/);
      await assert.rejects(ws.publishWorkflow("acme/linear/mine", "v1", { steps }), refused);
      await assert.rejects(ws.publishWorkflowByContent("acme/linear/mine", yamlOf("acme/linear/mine")), refused);
      await assert.rejects(ws.publishWorkflow("acme/linear/mine", "v1", { steps }, undefined, undefined, undefined, { upstream: { ...upstream, package: "acme/other" } }), refused);
      await assert.rejects(ws.createWorkflow("acme/linear/sync", { steps }), /package_conflict: acme\/linear\/sync-2 is under acme\/linear/, "the renamed copy is a new name too");
      assert.equal(await ws.getWorkflowMetadata("acme/linear/mine"), null, "a refused publish writes nothing");
      assert.equal(await ws.getStepMetadata("acme/linear/mine"), null);
      // Beside the prefix is not under it.
      await ws.publishWorkflow("acme/linear", "v1", { steps });
      await ws.publishWorkflow("acme/linearx/y", "v1", { steps });
      await ws.publishStep("acme/other/z", STEP_SRC("acme/other/z", "z"));
      // Once the package's items are gone, the prefix is free again.
      for (const w of ["acme/linear/sync", "acme/linear/push"]) await ws.deleteWorkflow(w);
      await ws.deleteStep("acme/linear/fetch");
      await ws.publishWorkflow("acme/linear/mine", "v1", { steps });
      await ws.publishStep("acme/linear/mine", STEP_SRC("acme/linear/mine", "x"));
    });

    it("an app holds the prefix like a step or a workflow: installed alone, a new app or workflow beside it is refused", async () => {
      const upstream = { package: "acme/board", version: "1.0.0", digest: "d1", source: { ref: "file:/tmp/acme-board" }, secrets: [] };
      await ws.publishApp("acme/board/issues", "h1", APP("Issues"), { upstream, source: "install" });
      await ws.publishApp("acme/board/issues", "h2", APP("Issues, forked"));
      const refused = /package_conflict: acme\/board\/mine is under acme\/board, an installed package/;
      await assert.rejects(ws.publishApp("acme/board/mine", "h3", APP("Mine")), refused);
      await assert.rejects(ws.publishWorkflow("acme/board/mine", "v1", { steps }), refused);
      assert.equal(await ws.getApp("acme/board/mine"), null, "a refused publish writes nothing");
      await ws.publishApp("acme/board/kit", "h4", APP("Kit"), { upstream, source: "install" });
      await ws.publishApp("acme/boards/mine", "h5", APP("Beside"));
      await ws.deleteApp("acme/board/issues");
      await ws.deleteApp("acme/board/kit");
      await ws.publishApp("acme/board/mine", "h3", APP("Mine"));
    });

    it("activate: false records the version and leaves the active pointer where it was", async () => {
      // Workflows.
      await ws.publishWorkflow("wf", "v1", { steps, params: { greeting: "local" } }, "local");
      const src = await ws.getWorkflowSource("wf", "v1");
      const update = await ws.publishWorkflowByContent("wf", src.replace("local", "upstream"), "upstream", undefined, undefined, { activate: false, source: "install" });
      assert.deepEqual(update, { version: "v2", changed: true });
      const meta = (await ws.getWorkflowMetadata("wf"))!;
      assert.equal(meta.active, "v1");
      assert.deepEqual(Object.keys(meta.versions), ["v1", "v2"]);
      assert.equal(meta.versions["v2"]?.source, "install");
      assert.equal((await ws.getWorkflow("wf")).params?.["greeting"], "local");
      assert.equal((await ws.listWorkflows()).find((w) => w.name === "wf")?.description, "local", "the listing shows the active version");
      assert.ok((await ws.getWorkflowSource("wf", "v2")).includes("upstream"));
      assert.deepEqual(
        await ws.publishWorkflowByContent("wf", src.replace("local", "upstream"), undefined, undefined, undefined, { activate: false }),
        { version: "v2", changed: false },
        "known content is a no-op",
      );
      assert.deepEqual(await ws.publishWorkflowByContent("wf", src, undefined, undefined, undefined, { activate: false }), { version: "v1", changed: false });
      assert.equal((await ws.getWorkflowMetadata("wf"))?.active, "v1");
      await ws.setActiveVersion("wf", "v2");
      assert.equal((await ws.getWorkflow("wf")).params?.["greeting"], "upstream", "activating it later is a rollback");
      await ws.publishWorkflowByContent("fresh", src.replace("name: wf", "name: fresh"), undefined, undefined, undefined, { activate: false });
      assert.equal((await ws.getWorkflowMetadata("fresh"))?.active, "v1", "a new name has nothing to keep: its first version is active");

      // Steps.
      const local = await ws.publishStep("kept", STEP_SRC("kept", "local"), "local");
      const next = await ws.publishStep("kept", STEP_SRC("kept", "upstream"), "upstream", undefined, { activate: false });
      assert.equal(next.changed, true);
      assert.deepEqual(await ws.listStepVersions("kept"), { active: local.version, versions: [local.version, next.version] });
      assert.ok((await ws.getStepSource("kept"))?.code.includes('"local"'), "the loadable source is still the active one");
      assert.ok((await ws.getStepVersionSource("kept", next.version)).includes('"upstream"'));
      assert.equal((await ws.listSteps()).find((s) => s.type === "kept")?.description, "local");
      assert.deepEqual(await ws.publishStep("kept", STEP_SRC("kept", "upstream"), undefined, undefined, { activate: false }), { version: next.version, changed: false });
      const fresh = await ws.publishStep("fresh", STEP_SRC("fresh", "x"), "x", undefined, { activate: false });
      assert.equal((await ws.listStepVersions("fresh")).active, fresh.version);

      // Apps: a draft, as when held.
      await ws.publishApp("app", "h1", APP("One"));
      assert.deepEqual(await ws.publishApp("app", "h2", APP("Two"), { activate: false }), { version: "v2", changed: true });
      assert.equal((await ws.getApp("app"))?.version, "v1");
      assert.equal((await ws.listApps()).find((a) => a.name === "app")?.title, "One");
      assert.deepEqual(await ws.publishApp("app", "h2", APP("Two"), { activate: false }), { version: "v2", changed: false });
      assert.equal((await ws.getApp("app"))?.version, "v1");
    });

    it("workflow names carry slashes: a workflow beside its namespace, created and deleted apart, and the rule for slashed names", async () => {
      await ws.publishWorkflow("acme", "v1", { steps }, "the root");
      await ws.publishWorkflow("acme/linear/sync", "v1", { steps, params: { x: 1 } }, "installed");
      await ws.publishWorkflow("acme/linear/push", "v1", { steps, params: { x: 2 } });
      assert.deepEqual(
        (await ws.listWorkflows()).map((w) => [w.name, w.activeVersion, w.description]),
        [["acme", "v1", "the root"], ["acme/linear/push", "v1", undefined], ["acme/linear/sync", "v1", "installed"]],
      );
      assert.ok((await ws.getWorkflowSource("acme/linear/sync", "v1")).includes("x: 1"));
      assert.equal((await ws.getWorkflow("acme/linear/sync")).name, "acme/linear/sync");
      assert.notEqual(await ws.getWorkflowHash("acme/linear/sync"), await ws.getWorkflowHash("acme/linear/push"));
      // A namespace is not a workflow: `acme/linear` is free until it has a version.
      assert.equal((await ws.createWorkflow("acme/linear", { steps })).name, "acme/linear");
      assert.equal((await ws.createWorkflow("acme/linear", { steps })).name, "acme/linear-2");
      // Deleting `acme` takes its own versions, never the names under it.
      assert.equal(await ws.deleteWorkflow("acme"), true);
      assert.equal(await ws.getWorkflowMetadata("acme"), null);
      assert.deepEqual((await ws.listWorkflows()).map((w) => w.name), ["acme/linear", "acme/linear-2", "acme/linear/push", "acme/linear/sync"]);
      assert.ok((await ws.getWorkflowSource("acme/linear/sync", "v1")).includes("x: 1"));
      assert.equal(await ws.deleteWorkflow("acme/linear/sync"), true);
      assert.equal(await ws.deleteWorkflow("acme/linear"), true);
      assert.deepEqual((await ws.listWorkflows()).map((w) => w.name), ["acme/linear-2", "acme/linear/push"]);
      // The rule, for a name with a slash: no empty, `.` or `..` segment, no `\` or `#`, no `runs`.
      for (const bad of ["acme/runs", "acme/runs/x", "acme//x", "acme/./x", "acme/../x", "/acme", "acme/", "acme\\x/y", "acme/each#1"]) {
        await assert.rejects(() => ws.publishWorkflow(bad, "v1", { steps }), /Invalid workflow name/, bad);
        await assert.rejects(() => ws.createWorkflow(bad, { steps }), /Invalid workflow name/, bad);
      }
      // A one-segment name is as free as it was.
      await ws.publishWorkflow("runs", "v1", { steps });
      assert.ok((await ws.listWorkflows()).some((w) => w.name === "runs"));
    });

    it("app names carry a package prefix: slashes are segments, and names that differ in punctuation are different apps", async () => {
      await ws.publishApp("acme/ui", "a1", APP("Kit"));
      await ws.publishApp("acme_ui", "b1", APP("Other"));
      await ws.publishApp("acme/ui/charts", "c1", APP("Nested under a name"));
      assert.deepEqual((await ws.listApps()).map((a) => [a.name, a.title]), [["acme/ui", "Kit"], ["acme/ui/charts", "Nested under a name"], ["acme_ui", "Other"]]);
      assert.ok((await ws.materializeAppVersion("acme/ui", "v1")).path.endsWith(join("acme", "ui", "v1")));
      assert.equal(await ws.deleteApp("acme_ui"), true);
      assert.deepEqual((await ws.listApps()).map((a) => a.name), ["acme/ui", "acme/ui/charts"]);
      await assert.rejects(ws.publishApp("bad@v1", "x", APP("x")), /reserved/);
      await assert.rejects(ws.publishApp("acme/v2", "x", APP("x")), /version label/);
      await assert.rejects(ws.publishApp("../x", "x", APP("x")), /Invalid app name/);
    });

    it("names that differ only in punctuation are different steps and workflows: published, read, versioned and deleted apart", async () => {
      // `pod/test` once landed on `pod_test`'s graph node (its key stripped
      // every non-alphanumeric); every backend must keep such pairs apart.
      await ws.publishStep("a/b", STEP_SRC("a/b", "slash"), "slash");
      await ws.publishStep("a_b", STEP_SRC("a_b", "underscore"), "underscore");
      await ws.publishWorkflow("a-b", "v1", { steps }, "dash");
      await ws.publishWorkflow("a_b", "v1", { steps, params: { x: 1 } }, "underscore");
      assert.deepEqual(
        (await ws.listSteps()).map((s) => [s.type, s.description]).sort(),
        [["a/b", "slash"], ["a_b", "underscore"]],
      );
      assert.ok((await ws.getStepSource("a/b"))?.code.includes('"slash"'));
      assert.ok((await ws.getStepSource("a_b"))?.code.includes('"underscore"'));
      assert.deepEqual((await ws.listWorkflows()).map((w) => [w.name, w.description]).sort(), [["a-b", "dash"], ["a_b", "underscore"]]);
      assert.ok((await ws.getWorkflowSource("a_b", "v1")).includes("x: 1"));
      assert.notEqual(await ws.getWorkflowHash("a-b"), await ws.getWorkflowHash("a_b"));
      // Versions stay apart: a second version of one is not a version of the other.
      await ws.publishStep("a_b", STEP_SRC("a_b", "underscore two"), "two");
      await ws.publishWorkflow("a_b", "v2", { steps, params: { x: 2 } });
      assert.deepEqual(await ws.listStepVersions("a/b"), { active: "v1", versions: ["v1"] });
      assert.deepEqual(await ws.listStepVersions("a_b"), { active: "v2", versions: ["v1", "v2"] });
      assert.deepEqual(Object.keys((await ws.getWorkflowMetadata("a-b"))!.versions), ["v1"]);
      assert.deepEqual(Object.keys((await ws.getWorkflowMetadata("a_b"))!.versions), ["v1", "v2"]);
      // Deleting one of a pair leaves the other whole …
      assert.equal(await ws.deleteStep("a_b"), true);
      assert.deepEqual((await ws.listSteps()).map((s) => s.type), ["a/b"]);
      assert.ok((await ws.getStepSource("a/b"))?.code.includes('"slash"'));
      assert.equal(await ws.deleteWorkflow("a-b"), true);
      assert.deepEqual((await ws.listWorkflows()).map((w) => w.name), ["a_b"]);
      assert.deepEqual(Object.keys((await ws.getWorkflowMetadata("a_b"))!.versions), ["v1", "v2"]);
      // … and the deleted name comes back as itself, not as its twin.
      await ws.publishStep("a_b", STEP_SRC("a_b", "underscore"), "underscore");
      assert.deepEqual((await ws.listSteps()).map((s) => [s.type, s.description]).sort(), [["a/b", "slash"], ["a_b", "underscore"]]);
    });

    it("deleteStepsByPublisher removes exactly that publisher's steps", async () => {
      await ws.publishStep("a", STEP_SRC("a", "a"), "a", "svc-1");
      await ws.publishStep("ns/b", STEP_SRC("ns/b", "b"), "b", "svc-1");
      await ws.publishStep("c", STEP_SRC("c", "c"), "c", "svc-2");
      assert.deepEqual((await ws.deleteStepsByPublisher("svc-1")).sort(), ["a", "ns/b"]);
      assert.deepEqual((await ws.listSteps()).map((s) => s.type), ["c"]);
    });

    it("getStepSource spans tiers: custom from the store, lib + core from the engine, null otherwise", async () => {
      await ws.publishStep("ns/custom", STEP_SRC("ns/custom", "x"));
      assert.equal((await ws.getStepSource("ns/custom"))?.origin, "custom");
      assert.equal((await ws.getStepSource("log"))?.origin, "core");
      assert.equal((await ws.getStepSource("github/fetch-pr"))?.origin, "lib");
      assert.equal(await ws.getStepSource("no/such/step"), null);
    });

    it("a pinned version is imported beside the active steps: its relative imports see the helpers' ACTIVE versions, and a reused label its own code", async () => {
      const MOD = (expr: string) => `import { g } from "./_h.js";\nimport { t } from "../_top.js";\nexport default { run: () => ${expr} };\n`;
      await ws.publishStep("pin/_top", `export const t = 10;\n`);
      await ws.publishStep("pin/sub/_h", `export const g = 1;\n`);
      const v1 = await ws.publishStep("pin/sub/s", MOD("g + t"));
      await ws.publishStep("pin/sub/s", MOD("(g + t) * 100"));
      await ws.publishStep("pin/sub/_h", `export const g = 2;\n`);
      const load = async () => {
        const { path, hash } = await ws.materializeStepVersion("pin/sub/s", v1.version);
        return { path, hash, run: (await import(pathToFileURL(path).href)).default.run as () => number };
      };
      const pinned = await load();
      assert.equal(pinned.run(), 12, "v1's own code over the helper's active version");
      assert.equal(pinned.hash, contentHash(MOD("g + t")));
      assert.deepEqual((await ws.listSteps()).map((s) => s.type), ["pin/sub/s"], "the file is never a step");
      await ws.materializeCustomSteps();
      assert.ok((await stat(pinned.path)).isFile(), "kept while its step is live");
      // Labels start over after a delete: v1 is other code now, and a pin runs that code.
      await ws.deleteStep("pin/sub/s");
      await ws.materializeCustomSteps();
      await assert.rejects(stat(pinned.path), "and gone with its step");
      assert.equal((await ws.publishStep("pin/sub/s", MOD("-(g + t)"))).version, v1.version);
      assert.equal((await load()).run(), -12);
    });

    it("materializeCustomSteps returns a directory holding every active custom step as a file", async () => {
      await ws.publishStep("flat", STEP_SRC("flat", "f"));
      await ws.publishStep("ns/nested", STEP_SRC("ns/nested", "n"));
      const root = await ws.materializeCustomSteps();
      assert.ok((await stat(join(root, "flat.ts"))).isFile());
      assert.ok((await stat(join(root, "ns", "nested.ts"))).isFile());
      assert.equal(await ws.materializeCustomSteps(), root, "idempotent");
    });

    // What only a graph refuses: an attribute or a link its schema does not declare.
    it("a graph holds what the dream reads and writes beside the workspace: a Concept's `types`, a pull request's `pr_state`, and a Concept ABOUT a record", { skip: impl.graph ? false : "not a graph" }, async () => {
      const b = impl.graph!();
      await ws.publishWorkflow("wf", "v1", { steps: [{ id: "a", type: "log", config: { message: "x" } }] });
      const [concept, artifact] = await b.nodes.writeMany([
        { type: "Concept", data: { name: "Finished Work", docs: "How work ends.", types: ["StrutJob", "StrutArtifact"] } },
        { type: "StrutArtifact", data: { job_id: "j-1", artifact_id: "pr", kind: "pull_request", title: "Group invoices", url: "https://github.com/acme/app/pull/7", pr_state: "merged" } },
      ]);
      const props = async (ref: string) => (await b.reader.getNode(ref))!.properties;
      assert.deepEqual((await props(concept!.ref_id))["types"], ["StrutJob", "StrutArtifact"]);
      assert.equal((await props(artifact!.ref_id))["pr_state"], "merged");
      await b.nodes.update(artifact!.ref_id, { remove: ["pr_state"] });
      assert.equal((await props(artifact!.ref_id))["pr_state"] ?? null, null);

      const [wf] = await b.query(`MATCH ${b.dialect.node("n", "StrutWorkflow")} RETURN n.ref_id AS ref`);
      for (const ref of [String(wf!["ref"]), artifact!.ref_id]) await b.edges.write({ edge: "ABOUT", source_ref_id: concept!.ref_id, target_ref_id: ref });
      const { edges } = await b.reader.neighbors(concept!.ref_id, { edge_types: ["ABOUT"], direction: "forward" });
      assert.deepEqual(edges.map((e) => e.target).sort(), [String(wf!["ref"]), artifact!.ref_id].sort());
    });

    it("a graph holds a trial's mark on the run, its sessions and tool calls, and its job, and a reader of work leaves them out by it", { skip: impl.graph ? false : "not a graph" }, async () => {
      const b = impl.graph!();
      const at = "2026-12-29T00:00:00.000Z";
      const types = (await Promise.all(["StrutRun", "StrutAgentSession", "StrutToolCall", "StrutJob"].map(async (t) => [t, await b.schemas.schema(t)] as const))).filter(([, s]) => s);
      for (const [t, s] of types) assert.equal(s!.attributes["trial"], "?boolean", `${t}.trial`);
      await b.nodes.writeMany([
        { type: "StrutRun", data: { run_id: "1", workflow_name: "job", run_status: "success", started_at: at, job: "trial-t0123456789-00000000", trial: true } },
        { type: "StrutRun", data: { run_id: "2", workflow_name: "job", run_status: "success", started_at: at, job: "j-1" } },
        { type: "StrutJob", data: { job_id: "trial-t0123456789-00000000", started_at: at, trial: true } },
        { type: "StrutJob", data: { job_id: "j-1", started_at: at } },
      ]);
      const work = await b.query(`MATCH ${b.dialect.node("r", "StrutRun")} WHERE r.trial IS NULL RETURN r.run_id AS run`);
      assert.deepEqual(work.map((r) => r["run"]), ["2"]);
      const jobs = await b.query(`MATCH ${b.dialect.node("j", "StrutJob")} WHERE j.trial = true RETURN j.job_id AS job`);
      assert.deepEqual(jobs.map((r) => r["job"]), ["trial-t0123456789-00000000"]);
    });
  });
}
