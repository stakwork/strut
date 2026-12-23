/**
 * Work ABOUT a node (plans/work-about-a-node.md): a chat or a job linked to
 * any graph node, kept on its own record. The rules (a person's removal is
 * kept and no workflow's run undoes it), a chat's links and who may make
 * them, a job's links and the index that finds a node's jobs, and how a
 * reader sees a link.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { aboutLinks, aboutNodes, changeLinks, liveLinks, openLink } from "./about.js";
import { createConversations, type ConversationRecord } from "./conversations.js";
import { createJobIndex } from "./job-index.js";
import { deleteJob, jobRoot, jobsAbout, jobsByUse, linkJob, readJobRecord, touchJob } from "./jobs.js";
import { shellCapability } from "./capabilities.js";
import { MemoryRunStore } from "./store.js";
import { encodeId } from "./session-store.js";
import { parseManifest } from "./apps/manifest.js";
import type { StepContext } from "./core.js";
import { aboutViews, linker } from "./steps/lib/about/_shared.js";
import linkStep from "./steps/lib/about/link.js";
import unlinkStep from "./steps/lib/about/unlink.js";
import startStep from "./steps/lib/job/start.js";
import launchStep from "./steps/lib/run/launch.js";

const PERSON = { by: "alice" };
const PASS = { by: "acme/canvas/upkeep", auto: true };

describe("about: the rules of a link", () => {
  it("links once, unlinks keeping the removal, and only a person links a removed one again", () => {
    const one = changeLinks(undefined, { node: "n1", why: "  the  login\nwork " }, PASS, "t1")!;
    assert.deepEqual(one, [{ node: "n1", by: "acme/canvas/upkeep", auto: true, why: "the login work", at: "t1" }]);
    assert.equal(changeLinks(one, { node: "n1" }, PERSON), null, "a link that is there changes nothing");

    const gone = changeLinks(one, { node: "n1", remove: true }, PERSON, "t2")!;
    assert.deepEqual(gone[0]!.removed, { by: "alice", at: "t2" });
    assert.deepEqual(liveLinks(gone), [], "a removed link is left out");
    assert.equal(changeLinks(gone, { node: "n1", remove: true }, PERSON), null, "removed again: nothing");

    assert.throws(() => changeLinks(gone, { node: "n1" }, PASS), /unlinked by alice at t2; only a person links it again/);
    const back = changeLinks(gone, { node: "n1" }, PERSON, "t3")!;
    assert.deepEqual(back, [{ node: "n1", by: "alice", at: "t3" }], "a person's link replaces the removal");
  });

  it("unlinking a node never linked keeps the removal, so no run adds it", () => {
    const no = changeLinks([], { node: "n2", remove: true }, PERSON, "t1")!;
    assert.deepEqual(aboutNodes(no), []);
    assert.throws(() => changeLinks(no, { node: "n2" }, PASS), /only a person/);
  });

  it("reads a record from before the list as one link, and refuses an empty or long node", () => {
    assert.deepEqual(aboutLinks("ws-1"), [{ node: "ws-1", by: "", at: "" }]);
    assert.deepEqual(aboutNodes([{ node: "a", by: "x", at: "" }, { node: "b", by: "x", at: "", removed: { by: "x", at: "" } }, { nope: 1 }]), ["a"]);
    assert.throws(() => changeLinks([], { node: " " }, PERSON), /1 to 200 characters/);
    assert.throws(() => changeLinks([], { node: "x".repeat(201) }, PERSON), /1 to 200 characters/);
  });

  it("names each node for a reader, opens it in the app that says it opens its type, else in Knowledge", () => {
    const links = [
      { node: "f1", by: "alice", why: "the work", at: "t1" },
      { node: "c1", by: "acme/x", auto: true as const, at: "t2" },
      { node: "gone", by: "alice", at: "t3" },
    ];
    const nodes = new Map([
      ["f1", { type: "Feature", name: "Passkey login", status: "active" }],
      ["c1", { type: "Concept", name: "Billing" }],
    ]);
    const views = aboutViews(links, nodes, new Map([["Feature", "acme/canvas/canvas"]]));
    assert.deepEqual(views, [
      { node: "f1", type: "Feature", name: "Passkey login", status: "active", why: "the work", by: "alice", at: "t1", open: openLink("acme/canvas/canvas", "f1") },
      { node: "c1", type: "Concept", name: "Billing", by: "acme/x", auto: true, at: "t2", open: openLink("strut/knowledge", "c1") },
    ]);
    assert.equal(openLink("strut/knowledge", "c1"), "?app=strut%2Fknowledge&input=node%3Dc1", "Jamie's own link to a Concept");
  });

  it("an app says which node types it opens", () => {
    const ok = parseManifest("title: Canvas\nopens: [Initiative, Feature]\n");
    assert.ok(ok.ok && ok.manifest.opens?.join() === "Initiative,Feature");
    const bad = parseManifest("title: Canvas\nopens: [feature]\n");
    assert.ok(!bad.ok && bad.errors.join().includes("CapitalizedLikeThis"));
  });

  it("a page's own call links as its viewer; any other run as its workflow", () => {
    const app = { name: "acme/canvas/canvas", version: "v1" } as never;
    assert.deepEqual(linker({ app, actor: "alice", path: "__run_step__/about/link" }), { by: "alice" });
    assert.deepEqual(linker({ app, actor: "alice", path: "__run_step__/about/link", nested: true }), { by: "acme/canvas/canvas", auto: true }, "a run the page started is the app's");
    assert.deepEqual(linker({ actor: "alice", workflow: "acme/canvas/upkeep", path: "acme/canvas/upkeep/link" }), { by: "acme/canvas/upkeep", auto: true });
  });
});

describe("about: chats and jobs keep their links", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-about-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const index = () =>
    createConversations({
      dataDir: dir,
      store: new MemoryRunStore(),
      sessions: { turns: async () => [], list: async () => [] } as never,
      getWorkflow: async () => ({ params: { wake: "w" } }) as never,
      running: () => false,
      liveState: () => undefined,
      artifactRefs: async () => undefined,
    });
  const chat = (c: ReturnType<typeof index>, id: string, actor = "alice") => c.launched(id, { runId: `r-${id}`, workflow: "orchestrator", actor, prompt: `about ${id}` });
  /** A page's own call, as its viewer. */
  const page = (services: unknown, actor = "alice") =>
    ({ app: { name: "acme/canvas/canvas", version: "v1" }, actor, services, runId: "r-page", path: "__run_step__/about/link" }) as unknown as StepContext;
  /** A step of a workflow's run (an automation's pass). */
  const pass = (services: unknown) =>
    ({ actor: "owner", workflow: "acme/canvas/upkeep", automation: { id: "a1" }, services, runId: "r-pass", path: "acme/canvas/upkeep/link" }) as unknown as StepContext;

  it("a chat's links: on its record, its row and its view; listed by node; not moved up its person's list", async () => {
    const c = index();
    await chat(c, "alice/c1");
    await chat(c, "alice/c2");
    const before = (await c.record("alice/c1"))!.updatedAt;
    const services = { conversations: c, dataDir: dir };

    const out = (await linkStep.run({ node: "f1", chat: "alice/c1", why: "the login" }, page(services))) as { about: unknown[] };
    assert.equal(out.about.length, 1);
    assert.equal((await c.record("alice/c1"))!.updatedAt, before, "a link is not a turn");
    const row = (await c.list({}, { actor: "alice" })).conversations.find((r) => r.id === "alice/c1");
    assert.deepEqual(row?.about, ["f1"]);
    assert.deepEqual((await c.list({ about: "f1" }, { actor: "alice" })).conversations.map((r) => r.id), ["alice/c1"]);
    const view = await c.get({ session: "alice/c1" }, { actor: "alice" });
    assert.deepEqual(view?.about?.map((l) => [l.node, l.by, l.why]), [["f1", "alice", "the login"]]);

    // Bob's page may not link Alice's chat; the workflow's run may link anyone's.
    await assert.rejects(() => linkStep.run({ node: "f1", chat: "alice/c2" }, page(services, "bob")) as Promise<unknown>, /No conversation "alice\/c2"/);
    await linkStep.run({ node: "f2", chat: "alice/c2", why: "judged" }, pass(services));
    assert.deepEqual((await c.list({ about: "f2" }, { actor: "alice" })).conversations.map((r) => r.id), ["alice/c2"]);

    // Alice unlinks it; the pass may not link it again, Alice may.
    await unlinkStep.run({ node: "f2", chat: "alice/c2" }, page(services));
    assert.deepEqual((await c.list({ about: "f2" }, { actor: "alice" })).conversations, []);
    await assert.rejects(() => linkStep.run({ node: "f2", chat: "alice/c2" }, pass(services)) as Promise<unknown>, /only a person links it again/);
    await linkStep.run({ node: "f2", chat: "alice/c2" }, page(services));
    assert.deepEqual((await c.list({ about: "f2" }, { actor: "alice" })).conversations.map((r) => r.id), ["alice/c2"]);

    await assert.rejects(() => linkStep.run({ node: "f1" }, page(services)) as Promise<unknown>, /name one chat or one job/);
    await assert.rejects(() => linkStep.run({ node: "f1", chat: "alice/c1" }, { ...page(services), trial: { id: "t" } } as never) as Promise<unknown>, /a trial changes nothing/);
  });

  it("a record and a row from before the list read as one link", async () => {
    const c = index();
    const at = new Date().toISOString();
    const rec: ConversationRecord = { id: "alice/old", title: "old", createdAt: at, updatedAt: at, rev: 1, viewers: ["alice"], turns: [], jobs: [], about: "ws-1" };
    await mkdir(join(dir, "conversations", "sessions"), { recursive: true });
    await writeFile(join(dir, "conversations", "sessions", `${encodeId("alice/old")}.json`), JSON.stringify(rec));
    await mkdir(join(dir, "conversations", "viewers"), { recursive: true });
    await writeFile(join(dir, "conversations", "viewers", "alice.json"), JSON.stringify({ conversations: { "alice/old": { id: "alice/old", title: "old", createdAt: at, updatedAt: at, turns: 0, about: "ws-1" } } }));
    await writeFile(join(dir, "conversations", "built.json"), "{}");
    const rows = (await c.list({ about: "ws-1" }, { actor: "alice" })).conversations;
    assert.deepEqual(rows.map((r) => [r.id, r.about]), [["alice/old", ["ws-1"]]]);
    const links = await c.link({ session: "alice/old", node: "ws-2" }, { by: "alice", viewer: { actor: "alice" } });
    assert.deepEqual(links.map((l) => l.node), ["ws-1", "ws-2"]);
  });

  it("a job's links: on its record, its view and its row; a node's jobs read off its marks alone; gone with the job", async () => {
    const services = { dataDir: dir };
    for (const j of ["j1", "j2", "j3"]) await touchJob(jobRoot(dir, j), j);
    await linkStep.run({ node: "f1", job: "j1" }, pass(services));
    await linkStep.run({ node: "f1", job: "j3" }, page(services));
    await linkStep.run({ node: "f2", job: "j2" }, page(services));
    assert.deepEqual((await jobsAbout(dir, "f1")).map((r) => r.name).sort(), ["j1", "j3"]);

    const jobs = createJobIndex({ dataDir: dir, store: new MemoryRunStore() });
    const listed = await jobs.list({ about: "f1" });
    assert.deepEqual(listed.jobs.map((j) => [j.job, j.about]).sort(), [["j1", ["f1"]], ["j3", ["f1"]]]);
    assert.deepEqual((await jobs.list({ about: "f1", prefix: "j3" })).jobs.map((j) => j.job), ["j3"]);
    assert.deepEqual((await jobs.get("j1"))?.about?.map((l) => [l.node, l.by, l.auto]), [["f1", "acme/canvas/upkeep", true]]);

    // Unlinked: the mark goes, the removal stays on the record.
    await unlinkStep.run({ node: "f1", job: "j3" }, page(services));
    assert.deepEqual((await jobsAbout(dir, "f1")).map((r) => r.name), ["j1"]);
    assert.equal((await readJobRecord(jobRoot(dir, "j3")))?.about?.[0]?.removed?.by, "alice");
    await assert.rejects(() => linkStep.run({ node: "f1", job: "j3" }, pass(services)) as Promise<unknown>, /only a person/);

    // A stale mark (a record written by hand) is dropped when read.
    await writeFile(join(dir, "jobs", ".about", "f2", "j1"), "");
    assert.deepEqual((await jobsAbout(dir, "f2")).map((r) => r.name), ["j2"]);
    assert.deepEqual(await readdir(join(dir, "jobs", ".about", "f2")), ["j2"]);

    await deleteJob(shellCapability(), jobRoot(dir, "j1"), "j1", undefined);
    assert.deepEqual(await readdir(join(dir, "jobs", ".about", "f1")), [], "a deleted job leaves no mark");
    await assert.rejects(() => linkJob(jobRoot(dir, "nope"), "nope", { node: "f1" }, PERSON), /No job "nope"/);
  });

  it("job/start { about } links the job it starts, as the run's workflow, before its run writes the record", async () => {
    // As the real launcher: the job's run writes its record a moment after
    // the launch returns, so there is none yet when job/start links it.
    const services = { dataDir: dir, jobs: { launch: async (o: { job: string }) => ({ job: o.job, runId: "r-job", callback: false }) } };
    const ctx = { actor: "alice", workflow: "acme/canvas/implement", services, runId: "r-impl", path: "acme/canvas/implement/start" } as unknown as StepContext;
    const out = (await startStep.run({ prompt: "Build it", title: "Passkey login", about: "f1" } as never, ctx)) as { job: string };
    assert.deepEqual((await jobsAbout(dir, "f1")).map((r) => r.name), [out.job]);
    assert.deepEqual((await readJobRecord(jobRoot(dir, out.job)))?.about?.map((l) => [l.node, l.by]), [["f1", "acme/canvas/implement"]]);
    // The run's own first write keeps the link, and the job is listed.
    await touchJob(jobRoot(dir, out.job), out.job);
    assert.deepEqual(aboutNodes((await readJobRecord(jobRoot(dir, out.job)))?.about), ["f1"]);
    const listed: string[] = [];
    for await (const r of jobsByUse(dir)) listed.push(r.name);
    assert.deepEqual(listed, [out.job]);
    // about/link still refuses a job that is not on file.
    await assert.rejects(() => linkStep.run({ node: "f1", job: "nope" }, pass(services)) as Promise<unknown>, /No job "nope"/);
  });
});

describe("about: a page's new chat about a node", () => {
  it("run/launch { about } hands the node to the launch from a page's own call, and refuses a workflow's", async () => {
    const seen: unknown[] = [];
    const services = { runs: { launch: async (q: unknown) => (seen.push(q), { runId: "r-1" }) } };
    const q = { workflow: "orchestrator", input: { prompt: "hi", session: "alice/0123456789ab" }, about: "f1" };
    const page = { app: { name: "strut/jamie", version: "v1" }, actor: "alice", services, runId: "r-page", path: "__run_step__/run/launch" } as unknown as StepContext;
    assert.deepEqual(await launchStep.run(q as never, page), { runId: "r-1" });
    assert.equal((seen[0] as { about?: string }).about, "f1");
    const run = { actor: "alice", workflow: "acme/canvas/upkeep", services, runId: "r-pass", path: "acme/canvas/upkeep/launch" } as unknown as StepContext;
    await assert.rejects(() => launchStep.run(q as never, run) as Promise<unknown>, /a page's own call only/);
    assert.equal(seen.length, 1);
  });
});

describe("about: which app opens a node", () => {
  it("reads the live apps' `opens`, the first by name when two say one type, and keeps it a while", async () => {
    const { appsOpening } = await import("./steps/lib/about/_shared.js");
    let lists = 0;
    const manifests: Record<string, string[] | undefined> = { "zeta/board": ["Feature"], "acme/canvas/canvas": ["Feature", "Initiative"], "strut/knowledge": undefined };
    const apps = {
      list: async () => (lists++, Object.keys(manifests).map((name) => ({ name }))),
      manifestOf: async (name: string) => ({ manifest: { opens: manifests[name] } }),
    };
    const map = await appsOpening({ apps });
    assert.deepEqual([...map].sort(), [["Feature", "acme/canvas/canvas"], ["Initiative", "acme/canvas/canvas"]]);
    await appsOpening({ apps });
    assert.equal(lists, 1, "read once for a while");
    assert.equal((await appsOpening({})).size, 0, "no apps service: none");
  });
});
