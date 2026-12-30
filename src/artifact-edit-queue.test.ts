import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createStrut } from "./createStrut.js";
import { defineStep } from "./core.js";
import { buildRegistry } from "./steps/registry.js";
import { openGraphBackend, type GraphBackend } from "./graph/backend.js";
import { listArtifactEdits, type ArtifactEditRecord } from "./graph/artifact-edits.js";
import { createPeople } from "./people.js";
import { FileRunStore } from "./store.js";
import { FileWorkspaceStore } from "./workspace.js";
import { buildJobEditPrompt, buildOrchestratorEditPrompt } from "./artifact-edit-queue.js";

const NO_SEED = {
  serveUi: false,
  enableChat: false,
  stt: false,
  job: false,
  orchestrator: false,
  builder: false,
  views: false,
  jamie: false,
  knowledge: false,
  earnings: false,
  concepts: false,
  systemWorkflows: false,
  browserWorkflows: false,
  journeyWorkflows: false,
  privacyWorkflows: false,
  mediaWorkflows: false,
} as const;

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 5_000,
  stepMs = 40,
  onTimeout?: () => Promise<unknown>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  const detail = onTimeout ? ` (state: ${JSON.stringify(await onTimeout())})` : "";
  throw new Error(`waitFor timed out after ${timeoutMs}ms${detail}`);
}

describe("artifact-edit-queue prompts (pure)", () => {
  it("passes editId, graph refId, and artifact ref without queue state, adding PDF guidance only for PDFs", () => {
    const htmlPrompt = buildOrchestratorEditPrompt({
      editId: "e-1",
      refId: "ref-1",
      seq: 1,
      jobId: "job-1",
      artifactId: "index.html",
      path: "index.html",
    });
    assert.ok(htmlPrompt.includes("editId: e-1"));
    assert.ok(htmlPrompt.includes("ref_id: ref-1"));
    assert.ok(htmlPrompt.includes('job "job-1"'));
    assert.ok(htmlPrompt.includes('artifact "index.html"'));
    assert.ok(!htmlPrompt.includes("PDF"));

    const pdfPrompt = buildJobEditPrompt({
      editId: "e-2",
      refId: "ref-2",
      seq: 2,
      jobId: "job-1",
      artifactId: "brief.pdf",
      path: "brief.pdf",
    });
    assert.ok(pdfPrompt.includes("editId: e-2"));
    assert.ok(pdfPrompt.includes("ref_id: ref-2"));
    assert.ok(pdfPrompt.includes("regenerate the PDF in place"));
  });
});

describe("artifact-edit-queue end-to-end (createStrut + graph)", () => {
  let dir: string;
  let graph: GraphBackend;
  let baseRegistry: Awaited<ReturnType<typeof buildRegistry>>["registry"];

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-artifact-edit-queue-"));
    graph = await openGraphBackend({ kind: "ladybug", path: join(dir, "graph.lbug"), namespace: "default" });
    baseRegistry = (await buildRegistry()).registry;
  });

  after(async () => {
    await graph?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("applies multiple consecutive standalone edits sequentially in seq order with APPLIED_BY -> StrutRun and Person edges", async () => {
    const jobId = "job-seq-1";
    const jobDir = join(dir, "jobs", jobId);
    await mkdir(jobDir, { recursive: true });
    await writeFile(join(jobDir, "notes.md"), "# Initial\n", "utf-8");

    const people = createPeople(join(dir, "people.db"));
    await people.setName("ada", "Ada Lovelace", "host");
    await people.close();

    const executionOrder: number[] = [];
    let inFlight = 0;
    let maxConcurrency = 0;

    const applyEditStep = defineStep({
      type: "test/apply-edit",
      input: z.object({ prompt: z.string() }),
      output: z.object({ text: z.string() }),
      async run(cfg) {
        inFlight++;
        maxConcurrency = Math.max(maxConcurrency, inFlight);
        try {
          const refMatch = cfg.prompt.match(/graph ref_id: ([^)]+)\)/);
          assert.ok(refMatch, `prompt should include graph ref_id: ${cfg.prompt}`);
          const node = await graph.reader.getNode(refMatch[1]!);
          assert.ok(node, "StrutArtifactEdit node must be readable from graph");
          const seq = Number(node.properties["seq"]);
          const comment = String(node.properties["comment"]);
          assert.equal(node.properties["edit_status"], "in_progress", "edit must be in_progress while running");
          executionOrder.push(seq);
          // Brief delay so queued edits definitely overlap with the first run.
          await new Promise((r) => setTimeout(r, 80));
          const prev = await readFile(join(jobDir, "notes.md"), "utf-8");
          await writeFile(join(jobDir, "notes.md"), `${prev}- [${seq}] ${comment}\n`, "utf-8");
          return { text: `Applied edit #${seq}: ${comment}` };
        } finally {
          inFlight--;
        }
      },
    });

    const workspace = new FileWorkspaceStore(join(dir, "ws-seq"));
    const strut = await createStrut({
      workspace,
      store: new FileRunStore(dir),
      dataDir: dir,
      graph,
      registry: { ...baseRegistry, "test/apply-edit": applyEditStep },
      resolveActor: (c) => c.req.header("x-strut-actor") ?? undefined,
      ...NO_SEED,
    });

    try {
      await workspace.publishWorkflowByContent(
        "job",
        [
          "name: job",
          "input:",
          "  prompt: { type: string }",
          "steps:",
          "  - id: apply",
          "    type: test/apply-edit",
          "    config:",
          '      prompt: "{{ input.prompt }}"',
          "  - id: result",
          "    type: pack",
          "    config:",
          '      text: "{{ apply.text }}"',
          "      artifacts: []",
        ].join("\n"),
      );

      const post = (comment: string, quote: string) =>
        strut.app.request(`/jobs/${jobId}/artifact-edits`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-strut-actor": "ada" },
          body: JSON.stringify({
            path: "notes.md",
            title: "Notes",
            targetKind: "text",
            targetQuote: quote,
            comment,
          }),
        });

      // Fire 3 consecutive edits rapidly.
      const r1 = await post("Add executive summary", "Initial");
      assert.equal(r1.status, 201);
      const b1 = (await r1.json()) as { edit: ArtifactEditRecord; runId?: string };
      assert.equal(b1.edit.seq, 1);
      assert.ok(b1.runId, "first edit should dispatch immediately");

      const r2 = await post("Fix Q2 numbers", "Initial");
      const r3 = await post("Polish conclusion", "Initial");
      assert.equal(r2.status, 201);
      assert.equal(r3.status, 201);

      // Wait until all 3 edits reach `applied`.
      const settled = await waitFor(
        async () => {
          const edits = await listArtifactEdits(graph, { jobId, path: "notes.md" });
          return edits.length === 3 && edits.every((e) => e.status === "applied") ? edits : null;
        },
        5_000,
        40,
        () => listArtifactEdits(graph, { jobId, path: "notes.md" }),
      );

      assert.deepEqual(executionOrder, [1, 2, 3], "edits must execute strictly in seq order");
      assert.equal(maxConcurrency, 1, "at most one edit runs on the artifact at a time");

      for (const e of settled) {
        assert.equal(e.authorActor, "ada");
        assert.equal(e.authorName, "Ada Lovelace");
        assert.ok(e.appliedAt && Date.parse(e.appliedAt) > 0, `edit #${e.seq} has appliedAt`);
        assert.ok(e.runId, `edit #${e.seq} has runId`);
        assert.ok(e.summary?.includes(`Applied edit #${e.seq}`), `edit #${e.seq} has summary`);

        // Verify Person -[:AUTHORED]-> StrutArtifactEdit
        const authors = (await graph.reader.neighbors(e.refId, { edge_types: ["AUTHORED"], direction: "reverse", limit: 10 })).edges;
        assert.equal(authors.length, 1, `edit #${e.seq} linked to Person`);

        // Verify StrutArtifactEdit -[:APPLIED_BY]-> StrutRun
        const runs = (await graph.reader.neighbors(e.refId, { edge_types: ["APPLIED_BY"], direction: "forward", limit: 10 })).edges;
        assert.equal(runs.length, 1, `edit #${e.seq} linked to StrutRun via APPLIED_BY`);
      }

      const content = await readFile(join(jobDir, "notes.md"), "utf-8");
      assert.equal(
        content,
        "# Initial\n- [1] Add executive summary\n- [2] Fix Q2 numbers\n- [3] Polish conclusion\n",
      );
    } finally {
      await strut.close();
    }
  });

  it("dispatches through orchestrator when conversationId is provided and waits for child job/continue run", async () => {
    const jobId = "job-orch-1";
    const jobDir = join(dir, "jobs", jobId);
    await mkdir(jobDir, { recursive: true });
    await writeFile(join(jobDir, "brief.pdf"), "%PDF-1.4\ninitial\n", "utf-8");
    // Ensure job record exists so `job/continue` accepts it.
    await writeFile(
      join(jobDir, "job.json"),
      JSON.stringify({ job: jobId, title: "Brief", createdAt: new Date().toISOString(), runs: [] }),
      "utf-8",
    );

    const orchPrompts: Array<{ prompt: string; session: string }> = [];
    const jobSeqs: number[] = [];
    const jobRunIds: string[] = [];

    const recordOrch = defineStep({
      type: "test/record-orch",
      input: z.object({ prompt: z.string(), session: z.string() }),
      output: z.object({ jobPrompt: z.string() }),
      async run(cfg) {
        orchPrompts.push({ prompt: cfg.prompt, session: cfg.session });
        return { jobPrompt: cfg.prompt };
      },
    });

    const applyPdfEdit = defineStep({
      type: "test/apply-pdf-edit",
      input: z.object({ prompt: z.string() }),
      output: z.object({ text: z.string() }),
      async run(cfg, ctx) {
        const refMatch = cfg.prompt.match(/graph ref_id: ([^)]+)\)/);
        assert.ok(refMatch);
        const node = await graph.reader.getNode(refMatch[1]!);
        assert.ok(node);
        const seq = Number(node.properties["seq"]);
        // Wait briefly so orchestrator finishes BEFORE the child job finishes!
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(
          (await graph.reader.getNode(refMatch[1]!))?.properties["edit_status"],
          "in_progress",
          "edit must stay in_progress until the child job finishes",
        );
        jobSeqs.push(seq);
        jobRunIds.push(ctx.runId);
        const prev = await readFile(join(jobDir, "brief.pdf"), "utf-8");
        await writeFile(join(jobDir, "brief.pdf"), `${prev}% edit ${seq}\n`, "utf-8");
        return { text: `Regenerated brief.pdf for edit #${seq}` };
      },
    });

    const workspace = new FileWorkspaceStore(join(dir, "ws-orch"));
    const strut = await createStrut({
      workspace,
      store: new FileRunStore(dir),
      dataDir: dir,
      graph,
      registry: {
        ...baseRegistry,
        "test/record-orch": recordOrch,
        "test/apply-pdf-edit": applyPdfEdit,
      },
      resolveActor: (c) => c.req.header("x-strut-actor") ?? undefined,
      ...NO_SEED,
    });

    try {
      await workspace.publishWorkflowByContent(
        "job",
        [
          "name: job",
          "input:",
          "  prompt: { type: string }",
          "steps:",
          "  - id: apply",
          "    type: test/apply-pdf-edit",
          "    config:",
          '      prompt: "{{ input.prompt }}"',
          "  - id: result",
          "    type: pack",
          "    config:",
          '      text: "{{ apply.text }}"',
          "      artifacts: []",
        ].join("\n"),
      );

      await workspace.publishWorkflowByContent(
        "orchestrator",
        [
          "name: orchestrator",
          "input:",
          "  prompt: { type: string }",
          "  session: { type: string, required: false }",
          "steps:",
          "  - id: rec",
          "    type: test/record-orch",
          "    config:",
          '      prompt: "{{ input.prompt }}"',
          '      session: "{{ input.session }}"',
          "  - id: cont",
          "    type: job/continue",
          "    config:",
          `      job: "${jobId}"`,
          '      prompt: "{{ rec.jobPrompt }}"',
          "  - id: result",
          "    type: pack",
          "    config:",
          '      text: "Applying your edit."',
          "      artifacts: []",
        ].join("\n"),
      );

      const post = (comment: string) =>
        strut.app.request(`/jobs/${jobId}/artifact-edits`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-strut-actor": "paul" },
          body: JSON.stringify({
            path: "brief.pdf",
            targetKind: "text",
            targetQuote: "Page 1 title",
            targetSelector: "pdf:page=1;rect=0.1,0.1,0.5,0.05",
            comment,
            conversationId: "paul/conv-live",
          }),
        });

      const r1 = await post("Make title larger");
      const r2 = await post("Fix footer date");
      assert.equal(r1.status, 201);
      assert.equal(r2.status, 201);

      const settled = await waitFor(async () => {
        const edits = await listArtifactEdits(graph, { jobId, path: "brief.pdf" });
        return edits.length === 2 && edits.every((e) => e.status === "applied") ? edits : null;
      });

      assert.equal(orchPrompts.length, 2);
      assert.deepEqual(orchPrompts.map((p) => p.session), ["paul/conv-live", "paul/conv-live"]);
      assert.ok(orchPrompts[0]!.prompt.includes("regenerate the PDF in place"));
      assert.deepEqual(jobSeqs, [1, 2]);
      assert.deepEqual(
        settled.map((e) => e.runId),
        jobRunIds,
        "edit runId should point to the applying child job run, not the orchestrator turn",
      );
      for (const e of settled) {
        const runs = await waitFor(async () => {
          const edges = (await graph.reader.neighbors(e.refId, { edge_types: ["APPLIED_BY"], direction: "forward", limit: 10 })).edges;
          return edges.length > 0 ? edges : null;
        });
        assert.equal(runs.length, 1, `edit #${e.seq} linked via APPLIED_BY to child StrutRun`);
      }
    } finally {
      await strut.close();
    }
  });

  it("marks a failing edit as failed and continues draining subsequent pending edits", async () => {
    const jobId = "job-fail-1";
    const jobDir = join(dir, "jobs", jobId);
    await mkdir(jobDir, { recursive: true });
    await writeFile(join(jobDir, "page.html"), "<h1>Hello</h1>", "utf-8");

    const maybeFailStep = defineStep({
      type: "test/maybe-fail",
      input: z.object({ prompt: z.string() }),
      output: z.object({ text: z.string() }),
      async run(cfg) {
        if (cfg.prompt.includes("edit #1 ")) {
          await new Promise((r) => setTimeout(r, 40));
          throw new Error("Simulated edit failure");
        }
        return { text: "Recovered on edit #2" };
      },
    });

    const workspace = new FileWorkspaceStore(join(dir, "ws-fail"));
    const strut = await createStrut({
      workspace,
      store: new FileRunStore(dir),
      dataDir: dir,
      graph,
      registry: { ...baseRegistry, "test/maybe-fail": maybeFailStep },
      ...NO_SEED,
    });

    try {
      await workspace.publishWorkflowByContent(
        "job",
        [
          "name: job",
          "input:",
          "  prompt: { type: string }",
          "steps:",
          "  - id: run",
          "    type: test/maybe-fail",
          "    config:",
          '      prompt: "{{ input.prompt }}"',
          "  - id: result",
          "    type: pack",
          "    config:",
          '      text: "{{ run.text }}"',
          "      artifacts: []",
        ].join("\n"),
      );

      await strut.app.request(`/jobs/${jobId}/artifact-edits`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "page.html", targetKind: "element", targetSelector: "h1", comment: "Break me" }),
      });
      await strut.app.request(`/jobs/${jobId}/artifact-edits`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "page.html", targetKind: "element", targetSelector: "h1", comment: "Succeed" }),
      });

      const settled = await waitFor(async () => {
        const edits = await listArtifactEdits(graph, { jobId, path: "page.html" });
        return edits.length === 2 && edits[0]!.status === "failed" && edits[1]!.status === "applied" ? edits : null;
      });

      assert.equal(settled[0]!.status, "failed");
      assert.ok(settled[0]!.summary?.includes("Simulated edit failure"));
      assert.equal(settled[1]!.status, "applied");
      assert.ok(settled[1]!.appliedAt);
    } finally {
      await strut.close();
    }
  });
});
