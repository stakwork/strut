/**
 * The read steps behind strut's own Recent Work pages (plans/recent-work.md
 * §5): `app/recent`, `meta/recent-workflows`, `job/recent`. Each lists the
 * person's own first, then what else the server has, and a person with no
 * history still gets the server's.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { recentWorkflows } from "../../../authoring.js";
import { createJobIndex } from "../../../job-index.js";
import { jobRoot, jobsCapability, touchJob } from "../../../jobs.js";
import { MemoryRunStore } from "../../../store.js";
import type { WorkflowListEntry } from "../../../workspace.js";
import appRecent from "../app/recent.js";
import jobList from "../job/list.js";
import jobRecent from "../job/recent.js";
import workflowsRecent from "../meta/recent-workflows.js";

const ctxOf = (services: unknown, actor?: string) => ({ runId: "r", path: "p", services, ...(actor ? { actor } : {}) }) as unknown as StepContext<StrutCapabilities>;

describe("app/recent", () => {
  const app = (id: string) => ({ type: "StrutApp", id });
  const apps = [
    { name: "strut/earnings", title: "Earnings", admin: true },
    { name: "strut/jamie", title: "Jamie" },
    { name: "strut/knowledge", title: "Knowledge", description: "Concepts, claims and their trials" },
    { name: "acme/board", title: "Board", owner: "ann" },
  ].map((a) => ({ activeVersion: "v1", versions: ["v1"], grants: {}, ...a }));
  const opened: Record<string, string> = { "strut/jamie": "2026-11-24T10:00:00.000Z" };
  const services = {
    apps: {
      list: async () => apps,
      calls: async (name: string, viewer: string | undefined) => ({ app: name, calls: viewer === "ann" && opened[name] ? [{ at: opened[name] }] : [] }),
    },
  };

  it("a person with no history gets the server's apps, an admin's left out, so the Knowledge app is named by its title", async () => {
    const out = await appRecent.run({}, ctxOf(services, "bob"));
    assert.deepEqual(out.items, [
      { name: "acme/board", what: "Board, on this server", node: app("acme/board") },
      { name: "strut/jamie", what: "Jamie, on this server", node: app("strut/jamie") },
      { name: "strut/knowledge", what: "Knowledge, on this server: Concepts, claims and their trials", node: app("strut/knowledge") },
    ]);
  });

  it("the apps the person opened come first, then the ones they made, then the rest", async () => {
    const out = await appRecent.run({}, ctxOf(services, "ann"));
    assert.deepEqual(out.items.map((i) => [i.name, i.what, i.at, i.mark, i.mine]), [
      ["strut/jamie", "Jamie, you opened it", "2026-11-24T10:00:00.000Z", "you opened it 2026-11-24", undefined],
      ["acme/board", "Board, you made it", undefined, undefined, true],
      ["strut/knowledge", "Knowledge, on this server: Concepts, claims and their trials", undefined, undefined, undefined],
    ]);
  });

  it("an app not made here says where it comes from, before its description: where a change to it goes", async () => {
    const origins: Record<string, string> = { "strut/jamie": "strut's own, from github.com/stakwork/strut", "strut/knowledge": "strut's own, from github.com/stakwork/strut", "acme/board": "repo github.com/acme/board, opened here" };
    const out = await appRecent.run({}, ctxOf({ apps: { ...services.apps, origin: async (name: string) => origins[name] } }, "bob"));
    assert.deepEqual(out.items, [
      { name: "acme/board", what: "Board, on this server, repo github.com/acme/board, opened here", node: app("acme/board"), mark: origins["acme/board"] },
      { name: "strut/jamie", what: "Jamie, on this server, strut's own, from github.com/stakwork/strut", node: app("strut/jamie"), mark: origins["strut/jamie"], shipped: true },
      { name: "strut/knowledge", what: "Knowledge, on this server, strut's own, from github.com/stakwork/strut: Concepts, claims and their trials", node: app("strut/knowledge"), mark: origins["strut/knowledge"], shipped: true },
    ]);
    assert.equal(out.total, 3, "all of them, for this person");
  });

  it("the ones opened the same day by name, so a page calling every minute moves none up", async () => {
    const at: Record<string, string> = { "strut/knowledge": "2026-11-24T10:05:00.000Z", "strut/jamie": "2026-11-24T10:00:00.000Z", "acme/board": "2026-11-23T23:59:00.000Z" };
    const calls = async (name: string) => ({ app: name, calls: at[name] ? [{ at: at[name] }] : [] });
    const out = await appRecent.run({}, ctxOf({ apps: { ...services.apps, calls } }, "bob"));
    assert.deepEqual(out.items.map((i) => i.name), ["strut/jamie", "strut/knowledge", "acme/board"]);
  });
});

describe("meta/recent-workflows", () => {
  const listed = [
    { name: "job", activeSource: "seed" },
    { name: "old", owner: "ann" },
    { name: "busy", description: "Runs a lot" },
    { name: "off", disabled: true },
    { name: "never" },
  ].map((w) => ({ activeVersion: "v1", versions: ["v1"], ...w })) as WorkflowListEntry[];
  const last: Record<string, number> = { busy: Date.parse("2026-11-24T09:00:00Z"), old: Date.parse("2026-11-01T09:00:00Z"), job: Date.parse("2026-11-24T11:00:00Z") };
  const workspace = { listWorkflows: async () => listed };
  const store = { lastRunAt: async (name: string) => last[name] ?? null };

  it("theirs first, then the rest newest run first; strut's own seeds and disabled ones left out", async () => {
    assert.deepEqual((await recentWorkflows(workspace, store, "ann", 8)).map((w) => [w.name, w.mine]), [
      ["old", true],
      ["busy", false],
      ["never", false],
    ]);
    assert.deepEqual((await recentWorkflows(workspace, store, undefined, 8)).map((w) => w.name), ["busy", "old", "never"], "no person: the server's, newest run first");
    assert.equal((await recentWorkflows(workspace, store, "ann", 1)).length, 1);
  });

  it("the step says whose each is, and when it last ran", async () => {
    const authoring = { recentWorkflows: (actor: string | undefined, limit: number) => recentWorkflows(workspace, store, actor, limit) };
    const workflow = (id: string) => ({ type: "StrutWorkflow", id });
    const out = await workflowsRecent.run({}, ctxOf({ authoring }, "bob"));
    assert.deepEqual(out.items, [
      { name: "busy", what: "on this server, Runs a lot", at: "2026-11-24T09:00:00.000Z", node: workflow("busy") },
      { name: "old", what: "on this server", at: "2026-11-01T09:00:00.000Z", node: workflow("old") },
      { name: "never", what: "on this server", node: workflow("never") },
    ]);
    const many = { recentWorkflows: async () => Array.from({ length: 11 }, (_, i) => ({ name: `w${i}`, mine: false })) };
    const cut = await workflowsRecent.run({}, ctxOf({ authoring: many }, "bob"));
    assert.deepEqual([cut.items.length, cut.total], [8, 11]);
  });

  it("the step shows the ones run the same day by name, so a schedule every few minutes moves none up", async () => {
    const ran = (name: string, at: string, mine = false) => ({ name, mine, lastRunAt: Date.parse(at) });
    const authoring = {
      recentWorkflows: async () => [ran("zeta", "2026-11-24T10:00:00Z"), ran("alpha", "2026-11-24T09:00:00Z"), ran("older", "2026-11-23T23:00:00Z"), ran("mine", "2026-11-01T09:00:00Z", true)],
    };
    const out = await workflowsRecent.run({}, ctxOf({ authoring }, "ann"));
    assert.deepEqual(out.items.map((i) => i.name), ["mine", "alpha", "zeta", "older"]);
  });
});

describe("job/recent", () => {
  it("says how many are the person's in all, unless that takes too long to count", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "job-recent-"));
    try {
      const jobs = jobsCapability(dataDir);
      for (let i = 0; i < 11; i++) await jobs.recordRun(`j-${i}`, { workflow: "job", runId: `r${i}`, actor: i === 5 ? "bob" : "ann", title: `Job ${i}` });
      const recent = async (more: object, actor: string) => {
        const out = await jobRecent.run({}, ctxOf({ jobs: createJobIndex({ dataDir, store: new MemoryRunStore(), ...more }) }, actor));
        return [out.items.length, out.total];
      };
      assert.deepEqual([await recent({}, "ann"), await recent({}, "bob"), await recent({}, "cat")], [[8, 10], [1, 1], [0, 0]]);
      assert.deepEqual(await recent({ searchBudgetMs: 0 }, "ann"), [8, undefined]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("the person's jobs, newest used first, with the repositories each checked out; never another person's", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "job-recent-"));
    try {
      const jobs = jobsCapability(dataDir);
      await jobs.recordRun("j-ann", { workflow: "job", runId: "r1", actor: "ann", title: "Read experiments.md" });
      const root = jobRoot(dataDir, "j-ann");
      await mkdir(join(root, "stadeum"), { recursive: true });
      await touchJob(root, "j-ann", { dir: join(root, "stadeum"), cache: join(dataDir, "repos", "github.com", "stakwork", "stadeum.git"), ref: "main" });
      await jobs.recordRun("j-bob", { workflow: "job", runId: "r2", actor: "bob", title: "Bob's" });
      const index = createJobIndex({ dataDir, store: new MemoryRunStore() });
      const services = { jobs: index };

      const ann = await jobRecent.run({}, ctxOf(services, "ann"));
      assert.equal(ann.items.length, 1);
      assert.deepEqual([ann.items[0]!.name, ann.items[0]!.what], ["Read experiments.md", "job j-ann; github.com/stakwork/stadeum"]);
      assert.ok(ann.items[0]!.at);
      assert.deepEqual((await index.list({ actor: "ann" })).jobs[0]!.repos, ["github.com/stakwork/stadeum"], "GET /jobs names a job's repositories");
      assert.deepEqual((await jobRecent.run({}, ctxOf(services, "cat"))).items, [], "a person with no jobs: none");
      assert.deepEqual((await jobRecent.run({}, ctxOf(services))).items, [], "no person: none");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("each job says what it delivered: its pull request with the state it reported and its link, else its newest deliverable", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "job-recent-"));
    try {
      const jobs = jobsCapability(dataDir);
      const outputs: Record<string, unknown> = {
        r1: { artifacts: [{ kind: "pull_request", title: "Add a page", url: "https://github.com/acme/site/pull/12", content: { state: "merged" } }] },
        // A later turn's screenshot: the pull request is still what it delivered.
        r2: { artifacts: [{ kind: "image", title: "The page", url: "https://example.com/page.png" }] },
        r3: { artifacts: [{ kind: "markdown", title: "Plan", content: "# Plan" }, { kind: "markdown", title: "Notes", content: "# Notes" }] },
      };
      await jobs.recordRun("j-pr", { workflow: "job", runId: "r1", actor: "ann", title: "Site page" });
      await jobs.recordRun("j-pr", { workflow: "job", runId: "r2", actor: "ann" });
      await jobs.recordRun("j-plan", { workflow: "job", runId: "r3", actor: "ann", title: "A plan" });
      await jobs.recordRun("j-none", { workflow: "job", runId: "r4", actor: "ann", title: "Nothing yet" });
      const store = { getRunSummary: async (_wf: string, id: string) => (outputs[id] ? { status: "success", output: outputs[id] } : null) };
      const index = createJobIndex({ dataDir, store: store as unknown as MemoryRunStore });

      const items = (await jobRecent.run({}, ctxOf({ jobs: index }, "ann"))).items;
      const byName = Object.fromEntries(items.map((i) => [i.name, i]));
      assert.equal(byName["Site page"]!.what, "job j-pr; delivered acme/site#12 (merged)");
      assert.equal(byName["Site page"]!.link, "https://github.com/acme/site/pull/12");
      assert.equal(byName["A plan"]!.what, 'job j-plan; delivered "Plan"', "its newest deliverable, the run's first");
      assert.equal(byName["A plan"]!.link, undefined);
      assert.equal(byName["Nothing yet"]!.what, "job j-none");
      assert.equal((await index.list({ actor: "ann" })).jobs[0]!.artifacts, undefined, "GET /jobs is unchanged: no deliverables unless asked");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("job/list says whose each job is, so another person's job on the same work is told apart from yours", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "job-list-"));
    try {
      const jobs = jobsCapability(dataDir);
      await jobs.recordRun("j-ann", { workflow: "job", runId: "r1", actor: "ann", title: "Landing page" });
      await jobs.recordRun("j-bob", { workflow: "job", runId: "r2", actor: "bob", title: "Landing page copy" });
      await jobs.recordRun("j-cat", { workflow: "job", runId: "r3", actor: "cat", title: "Landing page images" });
      // Ann went on with Cat's job: it is hers too.
      await jobs.recordRun("j-cat", { workflow: "job", runId: "r4", actor: "ann" });
      await jobs.recordRun("j-dan", { workflow: "job", runId: "r5", actor: "dan", title: "Landing page tests" });
      const people = { names: async (actors: string[]) => Object.fromEntries(actors.map((a) => [a, a === "bob" ? { name: "Bob" } : {}])) };
      const services = { jobs: createJobIndex({ dataDir, store: new MemoryRunStore() }), people };

      const whose = async (actor?: string) => Object.fromEntries((await jobList.run({ q: "landing page" }, ctxOf(services, actor))).jobs.map((j: { job: string; whose?: string }) => [j.job, j.whose]));
      assert.deepEqual(await whose("ann"), { "j-ann": "yours", "j-bob": "Bob's", "j-cat": "yours", "j-dan": "another person's" });
      assert.equal((await whose())["j-ann"], "another person's", "a run with no person has no jobs of its own");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("the ones used the same day by name, so moving between two jobs moves neither", async () => {
    const used = (job: string, title: string, usedAt: string) => ({ job, title, usedAt, runs: 1, holds: 0 });
    const jobs = {
      list: async () => ({ jobs: [used("j2", "Zed", "2026-11-24T10:00:00.000Z"), used("j1", "Add a page", "2026-11-24T09:00:00.000Z"), used("j0", "Older", "2026-11-20T09:00:00.000Z")] }),
      get: async () => null,
      read: async () => null,
    };
    const out = await jobRecent.run({}, ctxOf({ jobs }, "ann"));
    assert.deepEqual(out.items.map((i) => i.name), ["Add a page", "Zed", "Older"]);
  });
});
