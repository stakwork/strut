import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatPrMergePlanContext, planPrMergeWaves, updatePrPrompt, updateWavePrompt, type PrMergeInput } from "./pr-merge-plan.js";
import { buildPrMergePlan, collectSessionPrs, normalizePrCandidates } from "./steps/lib/git/pr-merge-plan.js";
import { readPullRequest, type PrStatusApi } from "./steps/lib/github/pr-status.js";
import { multiPrCandidatesOf } from "./apps/jamie/src/lib/pr.js";
import { conversationDeliverables, conversationJobIds, type ConversationDeliverable } from "./apps/jamie/src/lib/trace.js";
import type { ConversationTurn, JobView } from "./apps/jamie/src/lib/types.js";

function makePr(overrides: Partial<PrMergeInput> & { number: number; files: string[] }): PrMergeInput {
  const repo = overrides.repo ?? "stakwork/strut";
  return {
    url: `https://github.com/${repo}/pull/${overrides.number}`,
    repo,
    title: `PR #${overrides.number}`,
    state: "open",
    head: `feat/pr-${overrides.number}`,
    base: "main",
    headSha: `sha-${overrides.number}`,
    mergeable: true,
    mergeableState: "clean",
    checks: [{ name: "CI", status: "passed" }],
    counts: { passed: 1, failed: 0, running: 0, skipped: 0, total: 1 },
    ...overrides,
  };
}

describe("planPrMergeWaves", () => {
  it("groups disjoint PRs in the same repo into a single parallel wave", () => {
    const groups = planPrMergeWaves([
      makePr({ number: 10, files: ["src/a.ts"] }),
      makePr({ number: 11, files: ["src/b.ts"] }),
      makePr({ number: 12, files: ["src/c.ts"] }),
    ]);

    assert.equal(groups.length, 1);
    const g = groups[0]!;
    assert.equal(g.repo, "stakwork/strut");
    assert.equal(g.totalOpen, 3);
    assert.equal(g.waves.length, 1);
    assert.equal(g.waves[0]!.wave, 1);
    assert.equal(g.waves[0]!.label, "Merge in parallel");
    assert.deepEqual(
      g.waves[0]!.prs.map((p) => p.number),
      [10, 11, 12],
    );
    assert.equal(g.overlaps.length, 0);
    assert.equal(g.hasConflicts, false);
  });

  it("places pairwise overlapping PRs into 2 sequential waves with overlapping files called out", () => {
    const groups = planPrMergeWaves([
      makePr({ number: 20, title: "Refactor auth", files: ["src/auth.ts", "src/session.ts"] }),
      makePr({ number: 21, title: "Add SSO", files: ["src/auth.ts", "src/sso.ts"] }),
    ]);

    assert.equal(groups.length, 1);
    const g = groups[0]!;
    assert.equal(g.waves.length, 2);
    assert.equal(g.hasConflicts, true);
    assert.deepEqual(g.overlappingFiles, ["src/auth.ts"]);
    assert.deepEqual(g.overlaps, [{ prs: [20, 21], files: ["src/auth.ts"] }]);

    assert.deepEqual(
      g.waves[0]!.prs.map((p) => p.number),
      [20],
    );
    assert.equal(g.waves[0]!.label, "Merge first");

    assert.deepEqual(
      g.waves[1]!.prs.map((p) => p.number),
      [21],
    );
    assert.equal(g.waves[1]!.label, "Update after Wave 1 merges");
    assert.equal(g.waves[1]!.prs[0]!.blockedBy.length, 1);
    assert.equal(g.waves[1]!.prs[0]!.blockedBy[0]!.number, 20);
    assert.deepEqual(g.waves[1]!.prs[0]!.blockedBy[0]!.files, ["src/auth.ts"]);
  });

  it("minimizes reruns on a chain overlap (puts disjoint ends in Wave 1 and middle in Wave 2)", () => {
    const groups = planPrMergeWaves([
      makePr({ number: 1, files: ["a.ts"] }),
      makePr({ number: 2, files: ["a.ts", "b.ts"] }),
      makePr({ number: 3, files: ["b.ts"] }),
    ]);

    assert.equal(groups.length, 1);
    const g = groups[0]!;
    assert.equal(g.waves.length, 2);
    assert.deepEqual(
      g.waves[0]!.prs.map((p) => p.number),
      [1, 3],
    );
    assert.deepEqual(
      g.waves[1]!.prs.map((p) => p.number),
      [2],
    );
    assert.deepEqual(
      g.waves[1]!.prs[0]!.blockedBy.map((b) => ({ n: b.number, files: b.files })),
      [
        { n: 1, files: ["a.ts"] },
        { n: 3, files: ["b.ts"] },
      ],
    );
  });

  it("splits a 3-PR clique touching the same file into 3 sequential waves", () => {
    const groups = planPrMergeWaves([
      makePr({ number: 1, files: ["shared.ts"] }),
      makePr({ number: 2, files: ["shared.ts"] }),
      makePr({ number: 3, files: ["shared.ts"] }),
    ]);

    assert.equal(groups.length, 1);
    const g = groups[0]!;
    assert.equal(g.waves.length, 3);
    assert.deepEqual(
      g.waves.map((w) => w.prs.map((p) => p.number)),
      [[1], [2], [3]],
    );
    assert.deepEqual(
      g.waves[2]!.prs[0]!.blockedBy.map((b) => b.number),
      [1, 2],
    );
  });

  it("prioritizes clean ready PRs in Wave 1 ahead of dirty or failing overlapping PRs", () => {
    const groups = planPrMergeWaves([
      makePr({
        number: 5,
        files: ["src/core.ts"],
        mergeable: false,
        mergeableState: "dirty",
        checks: [{ name: "CI", status: "failed" }],
        counts: { passed: 0, failed: 1, running: 0, skipped: 0, total: 1 },
      }),
      makePr({
        number: 8,
        files: ["src/core.ts"],
        mergeable: true,
        mergeableState: "clean",
      }),
    ]);

    assert.equal(groups.length, 1);
    const g = groups[0]!;
    assert.equal(g.waves[0]!.prs[0]!.number, 8);
    assert.equal(g.waves[0]!.prs[0]!.ready, true);
    assert.equal(g.waves[0]!.prs[0]!.dirty, false);

    assert.equal(g.waves[1]!.prs[0]!.number, 5);
    assert.equal(g.waves[1]!.prs[0]!.dirty, true);
    assert.equal(g.waves[1]!.prs[0]!.counts.failed, 1);
  });

  it("excludes merged and closed PRs and omits repos with fewer than 2 open PRs", () => {
    const groups = planPrMergeWaves([
      makePr({ number: 1, state: "open", files: ["a.ts"] }),
      makePr({ number: 2, state: "merged", files: ["a.ts"] }),
      makePr({ number: 3, state: "closed", files: ["a.ts"] }),
    ]);

    assert.equal(groups.length, 0);
    assert.equal(formatPrMergePlanContext(groups), "");
  });

  it("does not treat PRs targeting different base branches as overlapping", () => {
    const groups = planPrMergeWaves([
      makePr({ number: 1, base: "main", files: ["shared.ts"] }),
      makePr({ number: 2, base: "release/v2", files: ["shared.ts"] }),
    ]);

    assert.equal(groups.length, 1);
    assert.equal(groups[0]!.waves.length, 1);
    assert.equal(groups[0]!.overlaps.length, 0);
  });

  it("formats a concise orchestrator context summary calling out waves and overlapping files", () => {
    const groups = planPrMergeWaves([
      makePr({ number: 12, title: "Add auth", files: ["src/auth.ts", "src/session.ts"] }),
      makePr({
        number: 15,
        title: "Update auth flow",
        files: ["src/auth.ts"],
        mergeable: false,
        mergeableState: "dirty",
      }),
    ]);

    const text = formatPrMergePlanContext(groups);
    assert.match(text, /stakwork\/strut/);
    assert.match(text, /Wave 1/);
    assert.match(text, /Wave 2/);
    assert.match(text, /#12 "Add auth"/);
    assert.match(text, /#15 "Update auth flow"/);
    assert.match(text, /overlaps #12 on src\/auth\.ts/);
    assert.match(text, /has merge conflicts/);
    assert.match(text, /Avoid rebasing or re-running CI on Wave 2\+/);
  });
});

describe("buildPrMergePlan step helper", () => {
  it("skips forge fetches for single-PR repos and collects per-PR errors without crashing", async () => {
    const fetched: string[] = [];
    const candidates = normalizePrCandidates([
      { url: "https://github.com/stakwork/solo/pull/1" },
      { url: "https://github.com/stakwork/strut/pull/100", job: "job-a" },
      { url: "https://github.com/stakwork/strut/pull/101", job: "job-b" },
      { url: "https://github.com/stakwork/strut/pull/102", job: "job-c" },
    ]);

    const res = await buildPrMergePlan(candidates, async (url) => {
      fetched.push(url);
      if (url.endsWith("/102")) throw new Error("github_not_found: cannot see #102");
      const num = url.endsWith("/100") ? 100 : 101;
      return {
        url,
        repo: "stakwork/strut",
        number: num,
        title: `PR ${num}`,
        state: "open",
        head: `branch-${num}`,
        base: "main",
        headSha: `sha-${num}`,
        mergeable: true,
        mergeableState: "clean",
        checks: [{ name: "test", status: "passed" }],
        counts: { passed: 1, failed: 0, running: 0, skipped: 0, total: 1 },
        files: ["src/shared.ts"],
      };
    });

    assert.equal(fetched.includes("https://github.com/stakwork/solo/pull/1"), false);
    assert.equal(res.groups.length, 1);
    assert.equal(res.groups[0]!.waves.length, 2);
    assert.equal(res.errors.length, 1);
    assert.equal(res.errors[0]!.number, 102);
    assert.match(res.contextText, /overlaps #100 on src\/shared\.ts/);
  });
});

describe("github/pr-status files option", () => {
  it("lists changed files including renames when files: true is passed", async () => {
    const api: PrStatusApi = {
      pulls: {
        async get() {
          return {
            data: {
              html_url: "https://github.com/stakwork/strut/pull/42",
              number: 42,
              title: "Rename helper",
              state: "open",
              mergeable: true,
              mergeable_state: "clean",
              head: { ref: "feat/rename", sha: "abc123" },
              base: { ref: "main" },
            },
          };
        },
        async listFiles() {
          return {
            data: [
              { filename: "src/new-name.ts", previous_filename: "src/old-name.ts" },
              { filename: "src/index.ts" },
            ],
          };
        },
      },
      checks: {
        async listForRef() {
          return { data: { check_runs: [] } };
        },
      },
      repos: {
        async getCombinedStatusForRef() {
          return { data: { statuses: [] } };
        },
      },
    };

    const status = await readPullRequest(api, "stakwork", "strut", 42, { files: true });
    assert.deepEqual(status.files, ["src/index.ts", "src/new-name.ts", "src/old-name.ts"]);
    assert.equal(status.filesTruncated, undefined);
  });
});

describe("Jamie PR Merge Plan UI helpers", () => {
  it("extracts only multi-PR repositories from conversation deliverables", () => {
    const deliv = (id: string, url: string, job: string): ConversationDeliverable => ({
      item: {
        job,
        artifact: { id, kind: "pull_request", title: `PR ${id}`, url },
      },
      turn: 1,
      runId: "r1",
      source: "Turn 1",
    });

    const candidates = multiPrCandidatesOf([
      deliv("1", "https://github.com/stakwork/solo/pull/1", "j1"),
      deliv("2", "https://github.com/stakwork/strut/pull/10", "j2"),
      deliv("3", "https://github.com/stakwork/strut/pull/11", "j3"),
      deliv("4", "https://github.com/stakwork/strut/pull/10", "j2"), // duplicate
    ]);

    assert.deepEqual(
      candidates.map((c) => `${c.repo}#${c.number}`),
      ["stakwork/strut#10", "stakwork/strut#11"],
    );
  });

  it("builds clear update prompts for dirty PRs and waves", () => {
    const groups = planPrMergeWaves([
      makePr({ number: 12, title: "Base refactor", files: ["src/a.ts"] }),
      makePr({ number: 15, title: "Feature B", files: ["src/a.ts"], mergeable: false, mergeableState: "dirty" }),
    ]);
    const wave2 = groups[0]!.waves[1]!;
    const prPrompt = updatePrPrompt(wave2.prs[0]!);
    assert.match(prPrompt, /stakwork\/strut#15/);
    assert.match(prPrompt, /resolve its merge conflicts/);
    assert.match(prPrompt, /after #12 merges/);

    const wavePrompt = updateWavePrompt("stakwork/strut", wave2);
    assert.match(wavePrompt, /Wave 2/);
    assert.match(wavePrompt, /#15/);
  });

  it("collectSessionPrs includes PRs from linked child jobs on view.jobs without duplicating them onto the planning job", async () => {
    const jobViews: Record<string, { job: string; artifacts: Array<{ id: string; kind: string; title: string; url: string }> }> = {
      "plan-job": { job: "plan-job", artifacts: [] },
      "impl-1": {
        job: "impl-1",
        artifacts: [{ id: "pr", kind: "pull_request", title: "PR 101", url: "https://github.com/stakwork/strut/pull/101" }],
      },
      "impl-2": {
        job: "impl-2",
        artifacts: [{ id: "pr", kind: "pull_request", title: "PR 102", url: "https://github.com/stakwork/strut/pull/102" }],
      },
    };
    const ctx = {
      actor: "alice",
      services: {
        conversations: {
          async get() {
            return {
              jobs: ["plan-job", "impl-1", "impl-2"],
              turns: [
                {
                  jobs: [{ job: "plan-job", runId: "r-plan", workflow: "job" }],
                  artifacts: [],
                  delivered: [],
                },
              ],
            };
          },
        },
        jobs: {
          async get(id: string) {
            return jobViews[id] ?? null;
          },
        },
      },
    } as never;

    const prs = await collectSessionPrs("alice/c-1", ctx);
    assert.deepEqual(
      prs.map((p) => ({ repo: p.repo, number: p.number, job: p.job })),
      [
        { repo: "stakwork/strut", number: 101, job: "impl-1" },
        { repo: "stakwork/strut", number: 102, job: "impl-2" },
      ],
    );
  });

  it("conversationJobIds + conversationDeliverables surface linked child-job PRs on chat reload for wave display", () => {
    const turns: ConversationTurn[] = [
      {
        turn: 0,
        runId: "r-orch-1",
        workflow: "orchestrator",
        at: "2026-12-31T10:00:00.000Z",
        status: "success",
        prompt: "implement the plan",
        jobs: [{ job: "plan-job", runId: "r-plan", workflow: "job" }],
        proposals: [],
      },
    ];
    const linkedJobs = ["plan-job", "impl-1", "impl-2"];
    assert.deepEqual(conversationJobIds(turns, linkedJobs), ["plan-job", "impl-1", "impl-2"]);

    const jobsById = new Map<string, JobView>([
      [
        "plan-job",
        {
          job: "plan-job",
          title: "Plan",
          runs: [{ runId: "r-plan", workflow: "job", status: "success" }],
          artifacts: [],
          files: [],
          holds: [],
          threads: [],
        } as unknown as JobView,
      ],
      [
        "impl-1",
        {
          job: "impl-1",
          title: "Impl 1",
          runs: [{ runId: "r-impl-1", workflow: "job", status: "success" }],
          artifacts: [{ id: "pr", kind: "pull_request", title: "Fix A", url: "https://github.com/stakwork/strut/pull/201" }],
          files: [],
          holds: [],
          threads: [],
        } as unknown as JobView,
      ],
      [
        "impl-2",
        {
          job: "impl-2",
          title: "Impl 2",
          runs: [{ runId: "r-impl-2", workflow: "job", status: "success" }],
          artifacts: [{ id: "pr", kind: "pull_request", title: "Fix B", url: "https://github.com/stakwork/strut/pull/202" }],
          files: [],
          holds: [],
          threads: [],
        } as unknown as JobView,
      ],
    ]);

    const { items } = conversationDeliverables(turns, jobsById);
    const candidates = multiPrCandidatesOf(items);
    assert.deepEqual(
      candidates.map((c) => ({ repo: c.repo, number: c.number, job: c.job })),
      [
        { repo: "stakwork/strut", number: 201, job: "impl-1" },
        { repo: "stakwork/strut", number: 202, job: "impl-2" },
      ],
    );
  });
});
