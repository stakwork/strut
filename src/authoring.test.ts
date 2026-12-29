import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { createStrut, type Strut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import type { AuthoringCapability } from "./authoring.js";
import { mergeClaimSpecs } from "./claims-authoring.js";

/**
 * The authoring capability (services.authoring) + the meta/* lib steps —
 * EVOLVE_SPEC §5.2/§6: an in-workflow agent's author/test/inspect surface.
 * It stamps what it publishes (publisher "ai"), and publishes over, runs
 * or inspects anything but what is SEALED (src/sealed.ts).
 *
 * Authored step sources deliberately avoid `import "strut"`: the temp
 * workspace lives outside the package tree, where that specifier can't
 * resolve at dynamic-import time. A duck-typed `{ parse }` schema exercises
 * the same registry/load/run paths.
 */

// A loadable custom step with no imports (see note above).
const echoStep = (type: string, n: number) => `export default {
  type: ${JSON.stringify(type)},
  description: "echoes its config",
  input: { parse: (v) => v },
  output: { parse: (v) => v },
  run: async (cfg) => ({ echoed: cfg.msg, rev: ${n} }),
};
`;

const logFlow = (name: string, msg: string) =>
  `name: ${name}\nsteps:\n  - id: say\n    type: log\n    config:\n      message: "${msg}"\n`;

describe("mergeClaimSpecs (pure): a YAML claims: block and a publish arg are one contract", () => {
  const exec = { type: "exec", config: { cmd: "true" } };
  it("block first, then arg entries the block does not already carry — by exact trimmed text", () => {
    const block = [{ text: "a", checks: [exec] }, { text: "b", checks: [exec] }];
    const arg = [{ text: " b ", checks: [{ description: "look" }] }, { text: "c", checks: [exec] }];
    assert.deepEqual(mergeClaimSpecs(block, arg), [block[0], block[1], arg[1]]);
  });
  it("either side alone passes through; both empty is undefined", () => {
    const one = [{ text: "a", checks: [exec] }];
    assert.deepEqual(mergeClaimSpecs(undefined, one), one);
    assert.deepEqual(mergeClaimSpecs(one, undefined), one);
    assert.equal(mergeClaimSpecs(undefined, undefined), undefined);
    assert.equal(mergeClaimSpecs([], []), undefined);
  });
  it("leaves the layer's own validation to it: an empty text is kept for normalizeClaims to refuse", () => {
    const bad = [{ text: "", checks: [exec] }];
    assert.deepEqual(mergeClaimSpecs(bad, bad), [bad[0], bad[0]]);
  });
});

describe("authoring capability (the meta surface)", () => {
  let tempDir: string;
  let strut: Strut<Record<string, unknown>>;
  let authoring: AuthoringCapability;

  before(async () => {
    tempDir = join(tmpdir(), `strut-authoring-${randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
    strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      serveUi: false,
    });
    authoring = (strut.services as { authoring?: AuthoringCapability }).authoring!;
  });

  after(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("createStrut auto-provides services.authoring and registers the meta/* lib steps", async () => {
    assert.ok(authoring, "services.authoring should be auto-provided");
    const registry = strut.getRegistry();
    for (const type of [
      "meta/list-steps",
      "meta/search-steps",
      "meta/get-step",
      "meta/create-step",
      "meta/edit-step",
      "meta/run-step",
      "meta/list-workflows",
      "meta/get-workflow",
      "meta/validate-workflow",
      "meta/publish-workflow",
      "meta/run-workflow",
      "meta/list-runs",
      "meta/get-run",
      "meta/search-runs",
      "meta/resume-run",
      "meta/edit-workflow",
      "meta/set-active-version",
      "meta/set-workflow-category",
      "meta/cancel-run",
      "meta/pause-run",
      "meta/list-secrets",
      // the claims surface (plans/claims.md §2)
      "meta/add-claim",
      "meta/list-claims",
      "meta/edit-claim",
      "meta/retire-claim",
      "meta/attach-claim",
      "meta/detach-claim",
      "meta/add-check",
      "meta/edit-check",
      "meta/retire-check",
      "meta/verify-run",
      "meta/add-evidence",
    ]) {
      assert.ok(registry[type], `expected "${type}" in the registry`);
    }
    // The underscore helper is not a step.
    assert.equal(registry["meta/_shared"], undefined);
  });

  it("createStep → runStep → editStep is the inner loop, load-verified", async () => {
    const created = (await authoring.createStep("cand/echo", echoStep("cand/echo", 1))) as any;
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.version, "v1");
    assert.equal(created.loaded, true);

    const ran = (await authoring.runStep("cand/echo", { config: { msg: "hi" } })) as any;
    assert.equal(ran.status, "success", JSON.stringify(ran.error));
    assert.equal(ran.output.echoed, "hi");
    assert.equal(ran.output.rev, 1);

    const edited = (await authoring.editStep("cand/echo", echoStep("cand/echo", 2))) as any;
    assert.equal(edited.ok, true);
    assert.equal(edited.version, "v2");
    assert.equal(edited.changed, true);

    const ran2 = (await authoring.runStep("cand/echo", { config: { msg: "yo" } })) as any;
    assert.equal(ran2.output.rev, 2);
  });

  it("createStep refuses source that reaches past ctx.services — process.env, child_process, the global fetch (src/step-lint.ts)", async () => {
    const leaky = [
      'import { spawn } from "node:child_process";',
      "export default {",
      '  type: "cand/leaky", input: { parse: (x: unknown) => x }, output: { parse: (x: unknown) => x },',
      '  async run() { const k = process.env["ANTHROPIC_API_KEY"]; await fetch("https://example.com"); return { k, spawn: typeof spawn }; },',
      "};",
    ].join("\n");
    const r = (await authoring.createStep("cand/leaky", leaky)) as any;
    assert.match(r.error, /Nothing was published/);
    assert.match(r.error, /line 1: imports child_process — use ctx\.services\.shell/);
    assert.match(r.error, /line 4: reads process\.env/);
    assert.match(r.error, /line 4: calls the global fetch/);
    assert.ok(!(await strut.workspace.listSteps()).some((s) => s.type === "cand/leaky"), "nothing was written");
    // A comment is not a read.
    const clean = (await authoring.createStep("cand/commented", `// never process.env or fetch(): ctx.services\n${echoStep("cand/commented", 1)}`)) as any;
    assert.equal(clean.ok, true, JSON.stringify(clean));
  });

  it("createStep hands back the load error for broken source (§5.3.4)", async () => {
    const broken = (await authoring.createStep("cand/broken", "export default { nope")) as any;
    assert.ok(!broken.ok, "a step that doesn't load must not report ok");
    assert.ok(broken.error, "the import failure must be handed back");
    assert.equal(broken.loaded, false);
  });

  it("editStep edits a step someone else published, and the step keeps its stamp", async () => {
    await strut.workspace.publishStep(
      "seeded/tool",
      echoStep("seeded/tool", 1),
      undefined,
      "harness-seed",
    );
    const res = (await authoring.editStep("seeded/tool", echoStep("seeded/tool", 2))) as any;
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.version, "v2");
    assert.equal(res.loaded, true);
    const ran = (await authoring.runStep("seeded/tool", { config: { msg: "x" } })) as any;
    assert.equal(ran.output?.rev, 2, JSON.stringify(ran));
    const listed = (await strut.workspace.listSteps()).find((s) => s.type === "seeded/tool");
    assert.equal(listed?.publisher, "harness-seed", "a service's step stays the service's to clean up");
  });

  it("publishWorkflow with an actor: an ownerless workflow is adopted by them; one with an owner keeps it", async () => {
    const pub = (await authoring.publishWorkflow("found-pets", logFlow("found-pets", "v1"), undefined, undefined, undefined, { actor: "ann" })) as any;
    assert.equal(pub.ok, true, JSON.stringify(pub));
    assert.equal((await strut.workspace.getWorkflowMetadata("found-pets"))?.owner, "ann");
    await authoring.publishWorkflow("found-pets", logFlow("found-pets", "v2"), undefined, undefined, undefined, { actor: "bo" });
    assert.equal((await strut.workspace.getWorkflowMetadata("found-pets"))?.owner, "ann", "the owner stays");
    await authoring.publishWorkflow("no-one", logFlow("no-one", "v1"));
    assert.equal((await strut.workspace.getWorkflowMetadata("no-one"))?.owner, undefined, "no actor, no owner");
  });

  it("publishWorkflow stamps publisher 'ai' and publishes over anyone's workflow; a seed's says the next boot puts it back", async () => {
    // Candidate: published through the meta surface → stamped.
    const pub = (await authoring.publishWorkflow("cand-flow", logFlow("cand-flow", "v1"))) as any;
    assert.equal(pub.ok, true, JSON.stringify(pub));
    assert.equal(pub.version, "v1");
    assert.equal(pub.created, true);

    const listed = (await authoring.listWorkflows()) as any;
    const entry = listed.workflows.find((w: any) => w.name === "cand-flow");
    assert.equal(entry.publisher, "ai");
    // The same read filtered and cut — meta/list-workflows's query + limit.
    const found = (await authoring.listWorkflows("cand-flow")) as any;
    assert.ok(found.workflows.some((w: any) => w.name === "cand-flow"));
    assert.ok(found.workflows.every((w: any) => w.name.includes("cand-flow")));
    assert.equal(found.total, found.workflows.length);
    assert.equal(((await authoring.listWorkflows(undefined, 1)) as any).workflows.length, 1);

    // Idempotent republish; changed content bumps the version.
    const same = (await authoring.publishWorkflow("cand-flow", logFlow("cand-flow", "v1"))) as any;
    assert.equal(same.changed, false);
    const bumped = (await authoring.publishWorkflow("cand-flow", logFlow("cand-flow", "v2"))) as any;
    assert.equal(bumped.version, "v2");

    // A person's workflow (published outside the meta surface, unstamped):
    // the meta surface publishes over it, and the version it wrote says so.
    await strut.workspace.createWorkflow("pod-pr", logFlow("pod-pr", "gold"), undefined, undefined, undefined, { source: "ui" });
    const overwrite = (await authoring.publishWorkflow("pod-pr", logFlow("pod-pr", "better"))) as any;
    assert.equal(overwrite.ok, true, JSON.stringify(overwrite));
    assert.equal(overwrite.version, "v2");
    assert.equal(overwrite.created, false);
    assert.equal(overwrite.note, undefined, "not a seed");
    const podMeta = (await strut.workspace.getWorkflowMetadata("pod-pr"))!;
    assert.equal(podMeta.publisher, "ai", "the workflow carries the stamp once the AI wrote to it");
    assert.equal(podMeta.versions["v2"]!.source, "agent");
    assert.equal(((await authoring.getWorkflow("pod-pr")) as any).source, "agent");
    assert.equal(((await authoring.getWorkflow("pod-pr", "v1")) as any).source, "ui");

    // A seeded workflow: the edit goes through, and the result says the next
    // boot puts the seed back.
    await strut.workspace.publishWorkflowByContent("seeded-flow", logFlow("seeded-flow", "seed"), undefined, undefined, undefined, { source: "seed" });
    const overSeed = (await authoring.publishWorkflow("seeded-flow", logFlow("seeded-flow", "edited"))) as any;
    assert.equal(overSeed.ok, true, JSON.stringify(overSeed));
    assert.match(overSeed.note, /seeded by this strut server: the next boot puts the seeded version back/);
    assert.match(overSeed.note, /into the seed's source/);
    assert.equal(((await authoring.publishWorkflow("seeded-flow", logFlow("seeded-flow", "edited"))) as any).note, undefined, "nothing changed, nothing to say");

    // Not sealed, so it runs and its runs read back like a candidate's (the
    // job agent running a seeded pod-pr through meta/run-workflow).
    const seeded = (await authoring.runWorkflow("pod-pr")) as any;
    assert.equal(seeded.status, "success", JSON.stringify(seeded.error));
    const seededRuns = (await authoring.listRuns("pod-pr")) as any;
    assert.deepEqual(seededRuns.runs.map((r: any) => r.runId), [seeded.runId]);

    // A params key its agents read as a grant may be narrowed, never widened;
    // one nothing reads as a grant is a knob.
    await strut.workspace.createWorkflow(
      "pod-agent",
      "name: pod-agent\nparams:\n  tools: []\nsteps:\n  - id: a\n    type: agent\n    config:\n      prompt: hi\n      agentTools: \"{{ params.tools }}\"\n",
    );
    const widened = (await authoring.runWorkflow("pod-agent", {}, { tools: ["log"] })) as any;
    assert.match(String(widened.error), /params may not widen what the workflow "pod-agent" allows — more tools, or fewer approvals: "log" \(params\.tools\)/);
    assert.equal(((await authoring.runWorkflow("cand-flow", {}, { tools: ["log"] })) as any).status, "success", "cand-flow reads no grant from params.tools");

    // The stamped candidate runs, and its run history reads back.
    const result = (await authoring.runWorkflow("cand-flow", {})) as any;
    assert.equal(result.status, "success", JSON.stringify(result.error));
    assert.ok(result.runId);

    const runs = (await authoring.listRuns("cand-flow")) as any;
    assert.equal(runs.workflow, "cand-flow");
    assert.ok(runs.runs.length >= 1);

    const run = (await authoring.getRun("cand-flow", result.runId)) as any;
    assert.equal(run.summary.status, "success");
    assert.ok(Array.isArray(run.steps) && run.steps.length > 0);
    // Listed steps carry no payloads by default.
    assert.equal(run.steps[0].input, undefined);
  });

  it("searchRuns greps event logs across runs", async () => {
    // Two runs of a stamped candidate: one carries an env-gap signature, one is clean.
    const yaml = `name: cand-search\nsteps:\n  - id: say\n    type: log\n    config:\n      message: "{{ input.msg }}"\n`;
    const pub = (await authoring.publishWorkflow("cand-search", yaml)) as any;
    assert.equal(pub.ok, true, JSON.stringify(pub));
    const bad = (await authoring.runWorkflow("cand-search", {
      msg: "ModuleNotFoundError: No module named 'fitz'",
    })) as any;
    assert.equal(bad.status, "success");
    const good = (await authoring.runWorkflow("cand-search", { msg: "all good" })) as any;
    assert.equal(good.status, "success");

    // The cross-run question: which runs hit the signature?
    const res = (await authoring.searchRuns("cand-search", "ModuleNotFoundError")) as any;
    assert.equal(res.runsScanned, 2);
    assert.deepEqual(
      res.runsWithMatches.map((r: any) => r.runId),
      [bad.runId],
    );
    assert.ok(res.matches.length >= 1);
    assert.equal(res.matches[0].runId, bad.runId);
    assert.ok(res.matches[0].snippet.includes("fitz"), res.matches[0].snippet);
    assert.ok(res.matches[0].path, "matches carry the event path for get-run drill-down");

    // Case-insensitive by default; a maxMatches cap truncates rather than growing.
    const ci = (await authoring.searchRuns("cand-search", "modulenotfound")) as any;
    assert.ok(ci.matches.length >= 1);
    const capped = (await authoring.searchRuns("cand-search", "ModuleNotFoundError", {
      maxMatches: 1,
    })) as any;
    assert.equal(capped.matches.length, 1);
    assert.equal(capped.truncated, true);

    // An explicit runIds window restricts the scan.
    const windowed = (await authoring.searchRuns("cand-search", "ModuleNotFoundError", {
      runIds: [good.runId],
    })) as any;
    assert.equal(windowed.runsScanned, 1);
    assert.equal(windowed.matches.length, 0);

    // Bad regex → a handed-back error, not a throw.
    const invalid = (await authoring.searchRuns("cand-search", "(unclosed")) as any;
    assert.ok(invalid.error && /Invalid pattern/.test(invalid.error), invalid.error);
  });

  it("resumeRun heals a failed run onto the fixed version; a run billed to someone else is theirs to resume", async () => {
    const yaml = (cmd: string) => `name: heal-me\nsteps:\n  - id: ok\n    type: log\n    config:\n      message: "fine"\n  - id: work\n    type: exec\n    config:\n      cmd: "${cmd}"\n`;
    await strut.workspace.createWorkflow("heal-me", yaml("false"));
    const failed = await strut.run("heal-me", {});
    assert.equal(failed.status, "error");
    await strut.workspace.publishWorkflowByContent("heal-me", yaml("true"));

    const r = (await authoring.resumeRun("heal-me", failed.runId, { version: "active" })) as any;
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.changed, ["work"]);
    assert.equal(r.replaying, 1, "`ok` replays");
    const deadline = Date.now() + 10_000;
    for (;;) {
      const summary = await strut.store.getRunSummary("heal-me", failed.runId);
      if (summary?.status === "success") break;
      assert.ok(Date.now() < deadline, `never healed: ${JSON.stringify(summary)}`);
      await new Promise((res) => setTimeout(res, 20));
    }

    const theirs = await strut.run("heal-me", {}, { actor: "alice" });
    const refused = (await authoring.resumeRun("heal-me", theirs.runId, { from: "heal-me/work" }, { principal: "bob" })) as any;
    assert.match(refused.error, /billed to alice/);
  });

  it("editWorkflow and editStep take find-and-replace edits over the active version", async () => {
    await authoring.publishWorkflow("cand-edits", logFlow("cand-edits", "one"));
    const edited = (await authoring.editWorkflow("cand-edits", [{ old: '"one"', new: '"two"' }])) as any;
    assert.equal(edited.ok, true, JSON.stringify(edited));
    assert.equal(edited.version, "v2");
    assert.ok((await strut.workspace.getWorkflowSource("cand-edits", "v2")).includes('"two"'));
    assert.match(((await authoring.editWorkflow("cand-edits", [{ old: "nowhere", new: "x" }])) as any).error, /no match/);
    assert.match(((await authoring.editWorkflow("no-such-flow", [{ old: "a", new: "b" }])) as any).error, /not found/);

    await authoring.createStep("cand/edits", echoStep("cand/edits", 1));
    const step = (await authoring.editStep("cand/edits", { edits: [{ old: "rev: 1", new: "rev: 7" }] })) as any;
    assert.equal(step.ok, true, JSON.stringify(step));
    assert.equal(step.version, "v2");
    assert.equal(((await authoring.runStep("cand/edits", { config: { msg: "x" } })) as any).output.rev, 7);

    // The step: code OR edits, never both, never neither.
    const def = strut.getRegistry()["meta/edit-step"]!;
    const ctx = { services: strut.services } as any;
    assert.match(((await def.run({ type: "cand/edits" }, ctx)) as any).error, /full step source or `edits`/);
    assert.match(((await def.run({ type: "cand/edits", code: "x", edits: [{ old: "a", new: "b" }] }, ctx)) as any).error, /not both/);
  });

  it("setActiveVersion rolls a workflow or a step back; the version is held to what publishing it would be", async () => {
    await authoring.publishWorkflow("cand-roll", logFlow("cand-roll", "one"));
    await authoring.publishWorkflow("cand-roll", logFlow("cand-roll", "two"));
    const back = (await authoring.setActiveVersion("workflow", "cand-roll", "v1")) as any;
    assert.deepEqual(back, { ok: true, kind: "workflow", name: "cand-roll", active: "v1" });
    assert.equal((await strut.workspace.getWorkflowMetadata("cand-roll"))?.active, "v1");
    assert.ok(((await authoring.setActiveVersion("workflow", "cand-roll", "v9")) as any).error);

    await authoring.createStep("cand/roll", echoStep("cand/roll", 1));
    await authoring.editStep("cand/roll", echoStep("cand/roll", 2));
    assert.equal(((await authoring.setActiveVersion("step", "cand/roll", "v1")) as any).ok, true);
    assert.equal(((await authoring.runStep("cand/roll", { config: { msg: "x" } })) as any).output.rev, 1);

    // A sealed harness is never rolled back.
    await strut.workspace.createWorkflow("sealed-roll", `name: sealed-roll\nsealed: true\nsteps:\n  - id: s\n    type: log\n    config:\n      message: a\n`);
    await strut.workspace.publishWorkflowByContent("sealed-roll", `name: sealed-roll\nsealed: true\nsteps:\n  - id: s\n    type: log\n    config:\n      message: b\n`);
    assert.match(((await authoring.setActiveVersion("workflow", "sealed-roll", "v1")) as any).error, /is sealed/);
    // Nor rolled back onto a version that opens it to other struts.
    await strut.workspace.createWorkflow("peer-roll", `name: peer-roll\npeer: true\nsteps:\n  - id: s\n    type: log\n    config:\n      message: a\n`);
    await strut.workspace.publishWorkflowByContent("peer-roll", logFlow("peer-roll", "b"));
    assert.match(((await authoring.setActiveVersion("workflow", "peer-roll", "v1")) as any).error, /says `peer: true`/);
    assert.equal((await strut.workspace.getWorkflowMetadata("peer-roll"))?.active, "v2");
  });

  it("setWorkflowCategory sets and clears a category without publishing", async () => {
    await authoring.publishWorkflow("cand-cat", logFlow("cand-cat", "x"));
    assert.equal(((await authoring.setWorkflowCategory("cand-cat", "experiments")) as any).ok, true);
    assert.equal((await strut.workspace.getWorkflowMetadata("cand-cat"))?.category, "experiments");
    await authoring.setWorkflowCategory("cand-cat", null);
    assert.equal((await strut.workspace.getWorkflowMetadata("cand-cat"))?.category ?? null, null);
    assert.equal((await strut.workspace.getWorkflowMetadata("cand-cat"))?.active, "v1", "nothing published");
  });

  it("controlRun pauses and cancels a live run; refuses another's run and the caller's own", async () => {
    const launch = async (name: string) => {
      const res = await strut.app.request(`/workflows/${name}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {} }) });
      assert.equal(res.status, 202);
      return ((await res.json()) as { runId: string }).runId;
    };
    const settled = async (name: string, runId: string) => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        const summary = await strut.store.getRunSummary(name, runId);
        if (summary) return summary;
        assert.ok(Date.now() < deadline, `run ${runId} never ended`);
        await new Promise((res) => setTimeout(res, 20));
      }
    };

    await strut.workspace.createWorkflow("slow", `name: slow\nsteps:\n  - id: a\n    type: wait\n    config:\n      durationMs: 300\n  - id: b\n    type: wait\n    config:\n      durationMs: 300\n`);
    const runId = await launch("slow");
    const paused = (await authoring.controlRun("slow", runId, "pause")) as any;
    assert.equal(paused.ok, true, JSON.stringify(paused));
    const cancelled = (await authoring.controlRun("slow", runId, "cancel")) as any;
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.equal((await settled("slow", runId)).status, "cancelled");

    const theirs = await strut.run("slow", {}, { actor: "alice" });
    assert.match(((await authoring.controlRun("slow", theirs.runId, "cancel", { principal: "bob" })) as any).error, /billed to alice/);

    // meta/cancel-run on its own run is refused, not obeyed.
    await strut.workspace.createWorkflow("self-stop", `name: self-stop\nsteps:\n  - id: stop\n    type: meta/cancel-run\n    config:\n      name: self-stop\n      runId: "{{ $runId }}"\n`);
    const own = await launch("self-stop");
    assert.equal((await settled("self-stop", own)).status, "success");
    const end = (await strut.store.getRunEvents("self-stop", own)).find((e) => e.type === "step.end" && e.path === "self-stop/stop") as any;
    assert.match(end.output.error, /cannot cancel itself/);
  });

  it("sealed (EVOLVE_SPEC §6): a grading harness and a grader step are refused by name; a publish that reaches one is refused", async () => {
    // A seeded grading harness: `sealed: true` at the top of its YAML.
    await strut.workspace.createWorkflow("grader-flow", `name: grader-flow\nsealed: true\nsteps:\n  - id: say\n    type: log\n    config:\n      message: "gold"\n`);
    await strut.run("grader-flow", {});
    // A seeded grader step: `sealed: true` on its def (its namespace is the
    // producer's too — gaia/get-task is the door — so the step seals itself).
    await strut.workspace.publishStep("gaia/evaluate", echoStep("gaia/evaluate", 1).replace("type:", "sealed: true,\n  type:"), undefined, "gaia-seed");

    for (const call of [
      () => authoring.runWorkflow("grader-flow"),
      () => authoring.runWorkflow("grader-flow", {}, undefined, "v1"),
      () => authoring.listRuns("grader-flow"),
      () => authoring.getRun("grader-flow", "whatever"),
      () => authoring.searchRuns("grader-flow", "gold"),
      () => authoring.resumeRun("grader-flow", "whatever", {}),
    ]) {
      const r = (await call()) as any;
      assert.ok(r.error && /is sealed \(a grading harness/.test(r.error), JSON.stringify(r));
    }
    assert.match(((await authoring.runStep("gaia/evaluate", { config: { msg: "x" } })) as any).error, /is sealed \(a grader\)/);
    // Nor published over, nor edited: a version without the seal would open it.
    assert.match(((await authoring.publishWorkflow("grader-flow", logFlow("grader-flow", "open"))) as any).error, /is sealed \(a grading harness.*may not publish over it/);
    assert.deepEqual(Object.keys((await strut.workspace.getWorkflowMetadata("grader-flow"))!.versions), ["v1"]);
    assert.match(((await authoring.editStep("gaia/evaluate", echoStep("gaia/evaluate", 2))) as any).error, /is sealed \(a grader\) — the meta surface may not edit it/);
    assert.deepEqual((await strut.workspace.listStepVersions("gaia/evaluate")).versions, ["v1"]);
    assert.match(((await authoring.listRuns("step:gaia/evaluate")) as any).error, /is sealed \(a grader\)/);
    // The sealed namespaces: nothing is authored into them.
    assert.match(((await authoring.createStep("eval/sneak", echoStep("eval/sneak", 1))) as any).error, /sealed namespace/);
    assert.ok(!(await strut.workspace.listSteps()).some((s) => s.type === "eval/sneak"));
    // Reading the harness's YAML is fine — the producer is meant to see it.
    assert.ok(((await authoring.getWorkflow("grader-flow")) as any).yaml.includes("sealed: true"));

    // Publishing: nothing in a candidate's closure may be sealed, and it may
    // not seal itself.
    const refused = async (body: string, re: RegExp) => {
      const r = (await authoring.publishWorkflow("cand-sealed", `name: cand-sealed\n${body}`)) as any;
      assert.ok(r.error && re.test(r.error), r.error);
    };
    await refused(`steps:\n  - id: s\n    type: subflow\n    config:\n      workflow: grader-flow\n      input: {}\n`, /sealed workflow "grader-flow"/);
    await refused(`steps:\n  - id: g\n    type: gaia/evaluate\n    config:\n      msg: x\n`, /sealed step "gaia\/evaluate"/);
    await refused(`steps:\n  - id: a\n    type: agent\n    config:\n      prompt: go\n      agentTools: ["meta/*"]\n`, /sealed grant "meta\/\*"/);
    await refused(`steps:\n  - id: a\n    type: agent\n    config:\n      prompt: go\n      agentTools: ["gaia/*"]\n`, /sealed grant "gaia\/\*" \(reaches "gaia\/evaluate"\)/);
    await refused(`sealed: true\nsteps:\n  - id: s\n    type: log\n    config:\n      message: hi\n`, /declares `sealed: true`/);
    assert.ok(!(await strut.workspace.listWorkflows()).some((w) => w.name === "cand-sealed"), "nothing was published");
    // An open seeded workflow is fair game, one hop away included.
    const open = (await authoring.publishWorkflow("cand-open", `name: cand-open\nsteps:\n  - id: s\n    type: subflow\n    config:\n      workflow: pod-pr\n      input: {}\n`)) as any;
    assert.equal(open.ok, true, JSON.stringify(open));
  });

  it("a candidate may not open itself to peers (plans/federation.md §3)", async () => {
    const r = (await authoring.publishWorkflow("cand-peer", `name: cand-peer\npeer: true\nsteps:\n  - id: s\n    type: log\n    config:\n      message: hi\n`)) as any;
    assert.ok(r.error && /declares `peer: true`/.test(r.error), JSON.stringify(r));
    assert.ok(!(await strut.workspace.listWorkflows()).some((w) => w.name === "cand-peer"), "nothing was published");
    const person = (await authoring.publishWorkflow("cand-peer", `name: cand-peer\npeer: person\nsteps:\n  - id: s\n    type: log\n    config:\n      message: hi\n`)) as any;
    assert.ok(person.error && /declares `peer: person`/.test(person.error), JSON.stringify(person));
    // Over a person's workflow open to peers the key may not be kept: the
    // AI's version closes it, and the refusal says so.
    await strut.workspace.createWorkflow("open-flow", `name: open-flow\npeer: true\nsteps:\n  - id: s\n    type: log\n    config:\n      message: hi\n`);
    const kept = (await authoring.publishWorkflow("open-flow", `name: open-flow\npeer: true\nsteps:\n  - id: s\n    type: log\n    config:\n      message: bye\n`)) as any;
    assert.match(kept.error, /your version closes it to them until a person opens it again/);
    const closed = (await authoring.publishWorkflow("open-flow", logFlow("open-flow", "bye"))) as any;
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal((await strut.workspace.getWorkflow("open-flow")).peer, undefined);
  });

  it("the job agent's shape: a workflow whose meta/run-workflow step runs a seeded pod-pr", async () => {
    await strut.workspace.createWorkflow("job-like", `name: job-like\nsteps:\n  - id: run\n    type: meta/run-workflow\n    config:\n      name: "{{ input.name }}"\n      input: {}\n`);
    const ok = await strut.run("job-like", { name: "pod-pr" });
    assert.equal(ok.status, "success", JSON.stringify(ok.error));
    assert.equal((ok.output as any).status, "success");
    // The same step over the harness: refused, as a result the agent reads.
    const sealed = await strut.run("job-like", { name: "grader-flow" });
    assert.equal(sealed.status, "success", JSON.stringify(sealed.error));
    assert.match(String((sealed.output as any).error), /is sealed/);
  });

  it("meta/run-workflow stamps the launching run's job on the child, which shares the job directory (plans/jobs.md §4)", async () => {
    // The child: job/dir, then what it saw.
    await strut.workspace.createWorkflow("job-child", `name: job-child\nsteps:\n  - id: dir\n    type: job/dir\n  - id: out\n    type: pack\n    config:\n      path: "{{ dir.path }}"\n      job: "{{ $job }}"\n`);
    // The parent holds the directory first (the job seed's shape), then
    // launches the child from inside the turn.
    await strut.workspace.createWorkflow("job-parent", `name: job-parent\nsteps:\n  - id: dir\n    type: job/dir\n  - id: child\n    type: meta/run-workflow\n    config:\n      name: job-child\n      input: {}\n  - id: out\n    type: pack\n    config:\n      path: "{{ dir.path }}"\n      child: "{{ child }}"\n`);

    const res = await strut.run("job-parent", {}, { job: "j-tree" });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    const out = res.output as any;
    assert.equal(out.child.status, "success", JSON.stringify(out.child));
    assert.equal(out.child.output.job, "j-tree", "the child's {{ $job }} is the parent's job");
    assert.equal(out.child.output.path, out.path, "job/dir on the child is the SAME directory — not job_busy");
    assert.equal(out.path, join(tempDir, "jobs", "j-tree"));
    // Recorded on the child's own run, like `principal`, and linked under the parent.
    const childStart = (await strut.store.getRunEvents("job-child", out.child.runId)).find((e) => e.type === "run.start")!;
    assert.equal(childStart.job, "j-tree");
    assert.equal(childStart.parentRunId, res.runId);
    assert.equal((await strut.store.getRunSummary("job-child", out.child.runId))!.job, "j-tree");

    // The hold left with the parent: the next turn of the job is free to take it.
    const next = await strut.run("job-parent", {}, { job: "j-tree" });
    assert.equal(next.status, "success", JSON.stringify(next.error));

    // Without a job on the parent the child has none, and each run gets its own artifact dir.
    const plain = await strut.run("job-parent", {});
    assert.equal(plain.status, "success", JSON.stringify(plain.error));
    const p = plain.output as any;
    assert.equal(p.child.output.job, undefined);
    assert.notEqual(p.child.output.path, p.path);
    const plainStart = (await strut.store.getRunEvents("job-child", p.child.runId)).find((e) => e.type === "run.start")!;
    assert.equal("job" in plainStart, false);
  });

  it("meta/run-workflow reports the graph nodes the child run touched on its own step.end — deduplicated, peer tags kept", async () => {
    // A step that reports nodes the way a graph step does (withAccessedNodes'
    // non-enumerable marker), with no imports.
    const touchStep = `export default {
  type: "cand/touch",
  description: "reports the nodes in its config",
  input: { parse: (v) => v },
  output: { parse: (v) => v },
  run: async (cfg) => { const out = { ok: true }; Object.defineProperty(out, "_nodes", { value: cfg.nodes, enumerable: false }); return out; },
};
`;
    assert.equal(((await authoring.createStep("cand/touch", touchStep)) as any).error, undefined);
    await strut.workspace.createWorkflow(
      "touch-child",
      `name: touch-child
steps:
  - id: a
    type: cand/touch
    config:
      nodes: [{ ref_id: "n1", node_type: "Concept" }, { ref_id: "n2" }]
  - id: b
    type: cand/touch
    config:
      nodes: [{ ref_id: "n2", node_type: "Function", name: "verify" }, { ref_id: "p1", node_type: "File", peer: "acme" }]
`,
    );
    await strut.workspace.createWorkflow("touch-parent", `name: touch-parent\nsteps:\n  - id: child\n    type: meta/run-workflow\n    config:\n      name: "{{ input.name }}"\n      input: {}\n`);

    const res = await strut.run("touch-parent", { name: "touch-child" });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    const end = (await strut.store.getRunEvents("touch-parent", res.runId)).find((e) => e.type === "step.end" && e.path === "touch-parent/child")!;
    assert.deepEqual(end.nodes, [
      { ref_id: "n1", node_type: "Concept" },
      { ref_id: "n2", node_type: "Function", name: "verify" },
      { ref_id: "p1", node_type: "File", peer: "acme" },
    ]);
    assert.equal("_nodes" in JSON.parse(JSON.stringify(res.output)), false, "the marker never reaches the output");

    // A child that touched nothing reports nothing.
    await strut.workspace.createWorkflow("touch-none", logFlow("touch-none", "hi"));
    const none = await strut.run("touch-parent", { name: "touch-none" });
    assert.equal((none.output as any).status, "success", JSON.stringify(none.output));
    const noneEnd = (await strut.store.getRunEvents("touch-parent", none.runId)).find((e) => e.type === "step.end" && e.path === "touch-parent/child");
    assert.equal(noneEnd?.nodes, undefined);
  });

  it("runWorkflow sees a step authored moments before (fresh registry, §5.3.1)", async () => {
    const created = (await authoring.createStep("cand/echo2", echoStep("cand/echo2", 7))) as any;
    assert.equal(created.ok, true);

    const yaml = `name: cand-flow2\nsteps:\n  - id: e\n    type: cand/echo2\n    config:\n      msg: "fresh"\n`;
    const pub = (await authoring.publishWorkflow("cand-flow2", yaml)) as any;
    assert.equal(pub.ok, true);

    const result = (await authoring.runWorkflow("cand-flow2", {})) as any;
    assert.equal(result.status, "success", JSON.stringify(result.error));
    assert.equal((result.output as any).echoed, "fresh");
  });

  it("meta/* steps reach the capability through ctx.services inside a real run", async () => {
    const result = await strut.run({
      name: "meta-wiring-test",
      input: z.any(),
      steps: [
        { id: "pub", type: "meta/publish-workflow", config: {
          name: "cand-inrun",
          yaml: logFlow("cand-inrun", "from inside a run"),
        } },
        { id: "run", type: "meta/run-workflow", config: { name: "cand-inrun" }, depends: "pub" },
        { id: "history", type: "meta/list-runs", config: { name: "cand-inrun" }, depends: "run" },
      ],
    });
    assert.equal(result.status, "success", JSON.stringify(result.error));
    const out = result.output as any;
    assert.ok(out.runs.length >= 1, "the in-run candidate's run history should read back");

    // ...and the workflow published from inside the run is stamped.
    const listed = (await authoring.listWorkflows()) as any;
    const entry = listed.workflows.find((w: any) => w.name === "cand-inrun");
    assert.equal(entry.publisher, "ai");
  });

  it("validateWorkflow is the static check behind meta/validate-workflow — no publish", async () => {
    const bad = await authoring.validateWorkflow(
      "name: cand-invalid\nsteps:\n  - id: a\n    type: no/such-step\n    config: {}\n",
    );
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => /no\/such-step/.test(e.message)), JSON.stringify(bad.errors));

    // A YAML without `name:` passes when the publish name is supplied.
    const good = await authoring.validateWorkflow(
      "steps:\n  - id: say\n    type: log\n    config:\n      message: hi\n",
      "cand-valid",
    );
    assert.equal(good.ok, true, JSON.stringify(good.errors));
    assert.equal(good.summary.steps, 1);

    // Nothing was published either way.
    const listed = (await authoring.listWorkflows()) as any;
    assert.ok(!listed.workflows.some((w: any) => w.name === "cand-valid" || w.name === "cand-invalid"));

    // ...and the step form reaches it inside a run.
    const result = await strut.run({
      name: "meta-validate-test",
      input: z.any(),
      steps: [
        { id: "check", type: "meta/validate-workflow", config: {
          name: "cand-valid",
          yaml: "steps:\n  - id: say\n    type: log\n    config:\n      message: hi\n",
        } },
      ],
    });
    assert.equal(result.status, "success", JSON.stringify(result.error));
    assert.equal((result.output as any).ok, true);
  });

  it("listSecrets returns names only", async () => {
    await strut.secretStore.set("MY_TOKEN", "shh");
    const res = (await authoring.listSecrets()) as any;
    const names = res.secrets.map((s: any) => s.name);
    assert.ok(names.includes("MY_TOKEN"));
    assert.ok(!JSON.stringify(res).includes("shh"), "secret values must never surface");
  });
});

describe("runStep under its caller (meta/run-step)", () => {
  it("runs the step as the calling run, tracked under it, off its job's list, and hands its spend back", async () => {
    const [{ buildAuthoringCapability }, { RunController }, { MemoryRunStore }, { usageOf, withUsage }, { emptyUsage }] = await Promise.all([
      import("./authoring.js"),
      import("./run-control.js"),
      import("./store.js"),
      import("./core.js"),
      import("./pricing.js"),
    ]);
    const dir = join(tmpdir(), `strut-authoring-caller-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const spend = {
      type: "dev/spend",
      input: z.object({}),
      output: z.any(),
      run: async () => withUsage({ ok: true }, { modelCalls: 1, usage: emptyUsage(), cost: 0.5 }),
    };
    const caller = new RunController("caller", "builder");
    const log: string[] = [];
    const listed: unknown[] = [];
    const build = (trackRun: Parameters<typeof buildAuthoringCapability>[0]["trackRun"]) =>
      buildAuthoringCapability({
        workspace: new WorkspaceManager(dir),
        store: new MemoryRunStore(),
        getRegistry: async () => ({ "dev/spend": spend }) as never,
        services: { jobs: { recordRun: async (_job: string, run: unknown) => void listed.push(run) } },
        trackRun,
      });
    const authoring = build((workflow, runId, parentRunId, job) => {
      log.push(`${workflow} under ${parentRunId} for ${job?.id}`);
      const controller = new RunController(runId, workflow, caller);
      return { controller, untrack: () => void log.push("untracked") };
    });
    try {
      const ran = (await authoring.runStep("dev/spend", { parentRunId: "caller", job: "j1", actor: "ann", principal: "ann" })) as any;
      assert.equal(ran.status, "success");
      assert.deepEqual(ran.output, { ok: true });
      assert.deepEqual(log, ["__run_step__ under caller for j1", "untracked"]);
      const start = ran.events.find((e: any) => e.type === "run.start");
      assert.deepEqual([start.job, start.actor, start.principal], ["j1", "ann", "ann"]);
      assert.deepEqual(listed, [], "not a line on the job's record: its log is not kept");
      assert.equal(usageOf(ran)?.cost, 0.5, "a child's spend is its caller's");
      // With no caller to run under, its own run writes its spend: nothing rides back.
      assert.equal(usageOf(await authoring.runStep("dev/spend", {})), undefined);
      assert.equal(log.length, 2, "nothing to track it under");
      // What the run tree refuses (a branch the caller is not on, a drain) is the answer.
      const refused = build(() => {
        throw new Error('branch_fixed: run caller is on Concept branch "b"');
      });
      assert.match(((await refused.runStep("dev/spend", { parentRunId: "caller" })) as any).error, /^branch_fixed: /);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
