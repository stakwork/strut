import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphBackend } from "./backend.js";
import type { JobView } from "../job-index.js";
import { createPeople, PEOPLE_IN_MEMORY } from "../people.js";
import { createStrut } from "../createStrut.js";
import { FileRunStore, MemoryRunStore } from "../store.js";
import { FileWorkspaceStore } from "../workspace.js";
import { createArtifactEdit, getArtifactEdit, listArtifactEdits, updateArtifactEditStatus } from "./artifact-edits.js";
import { ensureJobNode } from "./projector.js";
import { seedStrutDomain } from "./schema-seed.js";
import { nodeCount, testBackends } from "./test-util.js";
import { openGraphBackend } from "./backend.js";

for (const tb of testBackends()) {
  describe(`artifact-edits (${tb.name})`, { skip: tb.skip }, () => {
    let backend: GraphBackend;

    before(async () => {
      backend = await tb.open();
    });
    after(async () => {
      await tb.close(backend);
    });
    beforeEach(async () => {
      await tb.wipe(backend);
      await seedStrutDomain(backend);
    });

    const outTargets = async (ref: string, edge: string) =>
      (await backend.reader.neighbors(ref, { edge_types: [edge], direction: "forward", limit: 100 })).edges
        .filter((e) => e.source === ref)
        .map((e) => e.target)
        .sort();

    const inSources = async (ref: string, edge: string) =>
      (await backend.reader.neighbors(ref, { edge_types: [edge], direction: "reverse", limit: 100 })).edges
        .filter((e) => e.target === ref)
        .map((e) => e.source)
        .sort();

    it("upserts missing StrutArtifact, resolves Person, sequences edits with HAS_EDIT / NEXT_EDIT / AUTHORED", async () => {
      const people = createPeople(PEOPLE_IN_MEMORY);
      await people.setName("actor-ada", "Ada Lovelace", "host");
      await people.setName("actor-grace", "Grace Hopper", "host");

      const jobView = {
        job: "job-1",
        title: "Essay",
        usedAt: new Date().toISOString(),
        runs: [],
        artifacts: [],
        files: [],
        holds: [],
        urls: {},
        repos: [],
        sessions: [],
      } as unknown as JobView;
      const jobRef = (await ensureJobNode(backend, { get: async () => jobView }, "job-1"))!;

      const e1 = await createArtifactEdit(
        backend,
        {
          jobId: "job-1",
          path: "index.html",
          title: "Essay Page",
          targetKind: "text",
          targetQuote: "Introduction",
          comment: "Make the intro punchier",
          authorActor: "actor-ada",
          conversationId: "conv-1",
        },
        { people },
      );

      assert.equal(e1.seq, 1);
      assert.equal(e1.status, "pending");
      assert.equal(e1.authorActor, "actor-ada");
      assert.equal(e1.authorName, "Ada Lovelace");
      assert.equal(e1.targetKind, "text");
      assert.equal(e1.targetQuote, "Introduction");
      assert.equal(e1.conversationId, "conv-1");
      assert.ok(Date.parse(e1.createdAt) > 0);
      assert.equal(await nodeCount(backend, "StrutArtifact"), 1);
      assert.equal(await nodeCount(backend, "StrutArtifactEdit"), 1);
      assert.equal(await nodeCount(backend, "Person"), 1);

      const e2 = await createArtifactEdit(
        backend,
        {
          jobId: "job-1",
          path: "index.html",
          targetKind: "element",
          targetQuote: "Chart 1",
          targetSelector: "section.chart > svg",
          comment: "Use a darker blue palette",
          authorActor: "actor-grace",
        },
        { people },
      );

      const e3 = await createArtifactEdit(
        backend,
        {
          jobId: "job-1",
          path: "index.html",
          targetKind: "text",
          targetQuote: "Conclusion",
          comment: "Add a summary bullet list",
          authorActor: "actor-ada",
        },
        { people },
      );

      assert.deepEqual([e1.seq, e2.seq, e3.seq], [1, 2, 3]);
      assert.equal(await nodeCount(backend, "StrutArtifact"), 1, "reuses existing StrutArtifact");
      assert.equal(await nodeCount(backend, "Person"), 2, "Ada reused, Grace created");

      // StrutJob -[:HAS_ARTIFACT]-> StrutArtifact -[:HAS_EDIT]-> StrutArtifactEdit
      const [artifactRef] = await outTargets(jobRef, "HAS_ARTIFACT");
      assert.ok(artifactRef);
      assert.deepEqual(
        await outTargets(artifactRef, "HAS_EDIT"),
        [e1.refId, e2.refId, e3.refId].sort(),
      );

      // NEXT_EDIT chronological chain: e1 -> e2 -> e3
      assert.deepEqual(await outTargets(e1.refId, "NEXT_EDIT"), [e2.refId]);
      assert.deepEqual(await outTargets(e2.refId, "NEXT_EDIT"), [e3.refId]);
      assert.deepEqual(await outTargets(e3.refId, "NEXT_EDIT"), []);

      // Person -[:AUTHORED]-> StrutArtifactEdit
      const e1Authors = await inSources(e1.refId, "AUTHORED");
      const e2Authors = await inSources(e2.refId, "AUTHORED");
      const e3Authors = await inSources(e3.refId, "AUTHORED");
      assert.equal(e1Authors.length, 1);
      assert.equal(e2Authors.length, 1);
      assert.deepEqual(e1Authors, e3Authors, "same Person node authored e1 and e3");
      assert.notDeepEqual(e1Authors, e2Authors, "distinct Person node authored e2");

      // Chronological listing
      const listed = await listArtifactEdits(backend, { jobId: "job-1", path: "index.html" });
      assert.deepEqual(
        listed.map((e) => [e.seq, e.editId, e.authorName]),
        [
          [1, e1.editId, "Ada Lovelace"],
          [2, e2.editId, "Grace Hopper"],
          [3, e3.editId, "Ada Lovelace"],
        ],
      );

      await people.close();
    });

    it("keeps independent sequence counters per artifact and serializes concurrent appends", async () => {
      const [a1, a2, a3, b1] = await Promise.all([
        createArtifactEdit(backend, { jobId: "job-2", path: "a.html", targetKind: "text", comment: "First A", authorActor: "u1" }),
        createArtifactEdit(backend, { jobId: "job-2", path: "a.html", targetKind: "text", comment: "Second A", authorActor: "u1" }),
        createArtifactEdit(backend, { jobId: "job-2", path: "a.html", targetKind: "text", comment: "Third A", authorActor: "u1" }),
        createArtifactEdit(backend, { jobId: "job-2", path: "b.md", targetKind: "text", comment: "First B", authorActor: "u1" }),
      ]);

      assert.deepEqual([a1.seq, a2.seq, a3.seq], [1, 2, 3]);
      assert.equal(b1.seq, 1);

      const listA = await listArtifactEdits(backend, { jobId: "job-2", path: "a.html" });
      const listB = await listArtifactEdits(backend, { jobId: "job-2", path: "b.md" });
      assert.deepEqual(listA.map((e) => e.seq), [1, 2, 3]);
      assert.deepEqual(listB.map((e) => e.seq), [1]);

      // Verify linear NEXT_EDIT chain on a.html
      assert.deepEqual(await outTargets(a1.refId, "NEXT_EDIT"), [a2.refId]);
      assert.deepEqual(await outTargets(a2.refId, "NEXT_EDIT"), [a3.refId]);
    });

    it("transitions status (in_progress -> applied / failed), links APPLIED_BY -> StrutRun, and keeps failed edits visible", async () => {
      const runNode = await backend.nodes.write(
        {
          type: "StrutRun",
          data: {
            run_id: "run-42",
            workflow_name: "job",
            run_status: "success",
            started_at: Math.floor(Date.now() / 1000),
          },
        },
        "create",
      );

      const e1 = await createArtifactEdit(backend, {
        jobId: "job-3",
        path: "page.html",
        targetKind: "element",
        targetSelector: "h1",
        comment: "Change heading",
        authorActor: "u1",
      });
      const e2 = await createArtifactEdit(backend, {
        jobId: "job-3",
        path: "page.html",
        targetKind: "text",
        comment: "Bad edit",
        authorActor: "u1",
      });

      const inProg = await updateArtifactEditStatus(backend, e1.editId, { status: "in_progress" });
      assert.equal(inProg?.status, "in_progress");
      assert.equal(inProg?.appliedAt, undefined);

      const applied = await updateArtifactEditStatus(backend, e1.editId, {
        status: "applied",
        runId: "run-42",
        summary: "Updated h1 heading",
      });
      assert.equal(applied?.status, "applied");
      assert.equal(applied?.runId, "run-42");
      assert.equal(applied?.summary, "Updated h1 heading");
      assert.ok(applied?.appliedAt && Date.parse(applied.appliedAt) > 0);
      assert.deepEqual(await outTargets(e1.refId, "APPLIED_BY"), [runNode.ref_id]);

      const failed = await updateArtifactEditStatus(backend, e2.editId, {
        status: "failed",
        summary: "Target element not found",
      });
      assert.equal(failed?.status, "failed");

      // Failed edits must remain visible (edit_status avoids reader's status=failed filter)
      const fetchedFailed = await getArtifactEdit(backend, e2.editId);
      assert.equal(fetchedFailed?.status, "failed");

      const onlyApplied = await listArtifactEdits(backend, { jobId: "job-3", status: "applied" });
      assert.deepEqual(onlyApplied.map((e) => e.editId), [e1.editId]);

      const onlyFailed = await listArtifactEdits(backend, { jobId: "job-3", status: "failed" });
      assert.deepEqual(onlyFailed.map((e) => e.editId), [e2.editId]);

      const all = await listArtifactEdits(backend, { jobId: "job-3" });
      assert.deepEqual(all.map((e) => [e.seq, e.status]), [[1, "applied"], [2, "failed"]]);
    });
  });
}

describe("HTTP /jobs/:id/artifact-edits integration", () => {
  let dir: string;
  let graph: GraphBackend;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-artifact-edits-http-"));
    await mkdir(join(dir, "jobs", "job-http-1"), { recursive: true });
    await mkdir(join(dir, "jobs", "job-member-1"), { recursive: true });
    await mkdir(join(dir, "jobs", "job-no-graph"), { recursive: true });
    graph = await openGraphBackend({ kind: "ladybug", path: join(dir, "graph.lbug"), namespace: "default" });
  });

  after(async () => {
    await graph?.close();
    await rm(dir, { recursive: true, force: true });
  });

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

  it("creates, lists, and filters sequenced artifact edits over HTTP with actor resolution", async () => {
    const people = createPeople(join(dir, "people.db"));
    await people.setName("paul", "Paul Itoi", "host");
    await people.close();

    const strut = await createStrut({
      workspace: new FileWorkspaceStore(join(dir, "ws-1")),
      store: new FileRunStore(dir),
      dataDir: dir,
      graph,
      resolveActor: (c) => c.req.header("x-strut-actor") ?? undefined,
      ...NO_SEED,
    });

    try {
      const post1 = await strut.app.request("/jobs/job-http-1/artifact-edits", {
        method: "POST",
        headers: { "content-type": "application/json", "x-strut-actor": "paul" },
        body: JSON.stringify({
          path: "index.html",
          title: "Report",
          targetKind: "text",
          targetQuote: "Q1 revenue",
          comment: "Highlight the Q1 revenue number in bold",
          conversationId: "conv-abc",
        }),
      });
      assert.equal(post1.status, 201);
      const body1 = (await post1.json()) as { edit: { editId: string; seq: number; authorActor: string; authorName: string; status: string } };
      assert.equal(body1.edit.seq, 1);
      assert.equal(body1.edit.authorActor, "paul");
      assert.equal(body1.edit.authorName, "Paul Itoi");
      assert.equal(body1.edit.status, "pending");

      const post2 = await strut.app.request("/jobs/job-http-1/artifact-edits", {
        method: "POST",
        headers: { "content-type": "application/json", "x-strut-actor": "paul" },
        body: JSON.stringify({
          path: "index.html",
          targetKind: "element",
          targetSelector: "#chart-1",
          targetQuote: "Bar chart",
          comment: "Switch to horizontal bars",
        }),
      });
      assert.equal(post2.status, 201);
      const body2 = (await post2.json()) as { edit: { editId: string; seq: number } };
      assert.equal(body2.edit.seq, 2);

      const getAll = await strut.app.request("/jobs/job-http-1/artifact-edits?path=index.html");
      assert.equal(getAll.status, 200);
      const listed = (await getAll.json()) as { edits: Array<{ seq: number; editId: string; comment: string }> };
      assert.deepEqual(
        listed.edits.map((e) => [e.seq, e.editId]),
        [
          [1, body1.edit.editId],
          [2, body2.edit.editId],
        ],
      );

      const getPending = await strut.app.request("/jobs/job-http-1/artifact-edits?path=index.html&status=pending");
      assert.equal(getPending.status, 200);
      assert.equal(((await getPending.json()) as { edits: unknown[] }).edits.length, 2);

      const getApplied = await strut.app.request("/jobs/job-http-1/artifact-edits?path=index.html&status=applied");
      assert.equal(getApplied.status, 200);
      assert.equal(((await getApplied.json()) as { edits: unknown[] }).edits.length, 0);

      // Validation errors
      const badPath = await strut.app.request("/jobs/job-http-1/artifact-edits", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "../secret.txt", targetKind: "text", comment: "nope" }),
      });
      assert.equal(badPath.status, 400);

      const badKind = await strut.app.request("/jobs/job-http-1/artifact-edits", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "index.html", targetKind: "video", comment: "nope" }),
      });
      assert.equal(badKind.status, 400);

      const badStatus = await strut.app.request("/jobs/job-http-1/artifact-edits?status=bogus");
      assert.equal(badStatus.status, 400);
    } finally {
      await strut.close();
    }
  });

  it("allows signed-in members to read and submit artifact edits", async () => {
    const prevKey = process.env["STRUT_API_KEY"];
    process.env["STRUT_API_KEY"] = "test-admin-key";
    const strut = await createStrut({
      workspace: new FileWorkspaceStore(join(dir, "ws-member")),
      store: new MemoryRunStore(),
      dataDir: dir,
      graph,
      ...NO_SEED,
    });
    try {
      const ticketRes = await strut.app.request("/auth/ticket", {
        method: "POST",
        headers: { authorization: "Bearer test-admin-key", "content-type": "application/json" },
        body: JSON.stringify({ actor: "member-1", role: "member", name: "Sam Member" }),
      });
      assert.equal(ticketRes.status, 200);
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const redeem = await strut.app.request("/auth/session", {
        method: "POST",
        headers: { "content-type": "application/json", "x-strut-ui": "1" },
        body: JSON.stringify({ ticket }),
      });
      assert.equal(redeem.status, 200);
      const cookie = redeem.headers.get("set-cookie")?.split(";")[0] ?? "";
      assert.ok(cookie);

      const post = await strut.app.request("/jobs/job-member-1/artifact-edits", {
        method: "POST",
        headers: { "content-type": "application/json", "x-strut-ui": "1", cookie },
        body: JSON.stringify({ path: "notes.md", targetKind: "text", targetQuote: "Summary", comment: "Clarify timeline" }),
      });
      assert.equal(post.status, 201);
      const { edit } = (await post.json()) as { edit: { authorActor: string; authorName: string; seq: number } };
      assert.equal(edit.authorActor, "member-1");
      assert.equal(edit.authorName, "Sam Member");
      assert.equal(edit.seq, 1);

      const get = await strut.app.request("/jobs/job-member-1/artifact-edits?path=notes.md", {
        headers: { cookie },
      });
      assert.equal(get.status, 200);
      assert.equal(((await get.json()) as { edits: unknown[] }).edits.length, 1);
    } finally {
      if (prevKey === undefined) delete process.env["STRUT_API_KEY"];
      else process.env["STRUT_API_KEY"] = prevKey;
      await strut.close();
    }
  });

  it("returns 501 when no graph backend is configured", async () => {
    const strut = await createStrut({
      workspace: new FileWorkspaceStore(join(dir, "ws-2")),
      store: new MemoryRunStore(),
      dataDir: dir,
      ...NO_SEED,
    });
    try {
      const res = await strut.app.request("/jobs/job-no-graph/artifact-edits");
      assert.equal(res.status, 501);
    } finally {
      await strut.close();
    }
  });
});
