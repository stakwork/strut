import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { createStrut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { editPrFixes, jobRoot, jobsCapability, readJobRecord, touchJob } from "./jobs.js";
import {
  PR_FIXES_MAX,
  STRUT_SENT,
  WAKE_EXCERPT_MAX_BYTES,
  WAKE_EXCERPT_MAX_LINES,
  WAKE_SUMMARY_MAX_BYTES,
  checksFixPrompt,
  checksWakePrompt,
  createPrChecks,
  failedAt,
  formatFailureSummary,
  madeAt,
  outcomeOf,
  prOf,
  type PrChecksDeps,
} from "./pr-checks.js";
import type { PullRequestStatus as PrStatus } from "./steps/lib/git/_forge.js";
import prChecksStep from "./steps/lib/job/pr-checks.js";
import { fixPrompt } from "./apps/jamie/src/lib/pr.js";

// A job's pull request fails its checks: strut sends the job one turn to fix
// it (plans/pr-checks.md). The pure parts, the pass with every outside thing
// stubbed, the step, and the whole path through a strut with GitHub's API
// answered in-process (another forge's is src/packages/forge.test.ts).

const PR = "https://github.com/acme/app/pull/7";
const PR2 = "https://github.com/acme/app/pull/8";
const DAY = 24 * 60 * 60 * 1000;

/** When a check that is not running finished, unless it says: a minute ago. */
const DONE = new Date(Date.now() - 60_000).toISOString();
const later = (ms: number) => new Date(Date.now() + ms).toISOString();

type Check = [name: string, status: "failed" | "running" | "passed" | "skipped", finishedAt?: string];
function prStatus(url: string, checks: Check[], state: PrStatus["state"] = "open"): PrStatus {
  const n = Number(url.split("/").pop());
  const counts = { passed: 0, failed: 0, running: 0, skipped: 0, total: checks.length };
  for (const [, s] of checks) counts[s]++;
  return {
    url,
    repo: "acme/app",
    number: n,
    title: `PR ${n}`,
    state,
    head: `fix/${n}`,
    base: "main",
    headSha: String(n).repeat(40),
    mergeable: true,
    checks: checks.map(([name, status, finishedAt = DONE]) => ({ name, status, ...(status === "running" ? {} : { finishedAt }) })),
    counts,
  };
}

describe("who made a commit (madeAt)", () => {
  it("the checkout that committed, amended or picked it; never one that fetched, pulled or checked it out, nor for a merge, a rebase or an empty commit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-made-"));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const commit = async (cwd: string, file: string, ...more: string[]) => {
      await writeFile(join(cwd, file), file);
      git(cwd, "add", file);
      git(cwd, "commit", "-qm", `add ${file}`, ...more);
      return git(cwd, "rev-parse", "HEAD");
    };
    try {
      // As a job's checkout is made: a worktree of a bare cache (git/checkout).
      const [remote, person, job] = [join(dir, "remote.git"), join(dir, "person"), join(dir, "job")];
      git(dir, "init", "-q", "--bare", "-b", "main", remote);
      git(dir, "clone", "-q", remote, person);
      git(person, "checkout", "-qB", "main");
      const theirs = await commit(person, "a");
      git(person, "push", "-q", "origin", "main");
      git(dir, "clone", "-q", "--bare", remote, join(dir, "cache.git"));
      git(join(dir, "cache.git"), "worktree", "add", "-q", "--detach", job, theirs);
      git(job, "checkout", "-qb", "fix");
      const mine = await commit(job, "b");
      const amended = await commit(job, "c", "--amend");
      const nudge = await commit(job, "c", "--allow-empty");
      const pushed = await commit(person, "d");
      git(job, "pull", "-q", "--no-rebase", "--no-edit", person, "main");
      const merged = git(job, "rev-parse", "HEAD");
      const after = await commit(job, "f");
      const pushed2 = await commit(person, "e");
      git(job, "fetch", "-q", person, "main");
      git(job, "checkout", "-q", "--detach", "FETCH_HEAD");
      git(job, "checkout", "-q", "fix");
      git(job, "rebase", "-q", pushed2);
      const rebased = git(job, "rev-parse", "HEAD");
      // A checkout whose commits came packed, as a clone of a real one's do.
      const packed = join(dir, "packed");
      git(person, "gc", "-q");
      git(dir, "clone", "-q", `file://${person}`, packed);
      const [bare, real] = [await commit(packed, "e", "--allow-empty"), await commit(packed, "g")];
      git(packed, "checkout", "-q", "--detach", "HEAD~2");
      git(packed, "cherry-pick", real);
      const picked = git(packed, "rev-parse", "HEAD");
      git(packed, "checkout", "-q", "main");
      await commit(packed, "h");
      git(packed, "checkout", "-q", "--detach", picked);
      git(packed, "merge", "-q", "--no-ff", "--no-commit", "main");
      git(packed, "commit", "-qm", "merged by hand, as one with conflicts is");
      const byHand = git(packed, "rev-parse", "HEAD");
      assert.equal(new Set([mine, amended, nudge, merged, after, rebased, theirs, pushed, pushed2, bare, real, picked, byHand]).size, 13);
      for (const sha of [mine, amended, after, real, picked]) assert.ok(Math.abs((await madeAt([join(dir, "nowhere"), job, packed], sha))! - Date.now() / 1000) < 60);
      for (const sha of [theirs, pushed, pushed2, nudge, merged, rebased, bare, byHand, "f".repeat(40), "HEAD"]) assert.equal(await madeAt([job, packed], sha), undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("pull request checks: the pure parts", () => {
  it("prOf: a pull_request artifact's link on any forge, from its url or its content; anything else is none", () => {
    assert.deepEqual(prOf({ kind: "pull_request", url: `${PR}/files` }), { url: PR, repo: "acme/app", number: 7 });
    assert.equal(prOf({ kind: "pull_request", content: JSON.stringify({ url: PR }) })?.url, PR);
    assert.equal(prOf({ kind: "pull_request", content: PR })?.url, PR);
    assert.equal(prOf({ kind: "url", url: PR }), null, "only a pull request");
    assert.deepEqual(prOf({ kind: "pull_request", url: "https://gitlab.com/acme/app/-/merge_requests/7" }), { url: "https://gitlab.com/acme/app/-/merge_requests/7", repo: "acme/app", number: 7 });
    assert.equal(prOf({ kind: "pull_request", url: "http://git.acme.test/acme/app/pulls/7" }), null, "never over plain http to another machine");
  });

  it("outcomeOf: merged or closed is over; a running check waits; failed only once none runs", () => {
    assert.equal(outcomeOf(prStatus(PR, [["build", "failed"]], "merged")), "over");
    assert.equal(outcomeOf(prStatus(PR, [["build", "failed"]], "closed")), "over");
    assert.equal(outcomeOf(prStatus(PR, [["build", "failed"], ["lint", "running"]])), "running");
    assert.equal(outcomeOf(prStatus(PR, [["build", "passed"], ["docs", "skipped"]])), "clean");
    assert.equal(outcomeOf(prStatus(PR, [])), "clean", "no checks: nothing to fix");
    assert.equal(outcomeOf(prStatus(PR, [["build", "failed"], ["lint", "passed"]], "draft")), "failed");
  });

  it("failedAt: the last failed check to finish; none without a time, or with no failure", () => {
    const s = prStatus(PR, [["build", "failed", "2026-11-26T09:11:46Z"], ["lint", "failed", "2026-11-26T09:10:00Z"], ["docs", "passed", "2026-11-26T09:20:00Z"]]);
    assert.equal(failedAt(s), Date.parse("2026-11-26T09:11:46Z"));
    assert.equal(failedAt({ checks: [{ name: "deploy", status: "failed" }] }), undefined);
    assert.equal(failedAt(prStatus(PR, [["build", "passed"]])), undefined);
  });

  it("the fix turn's words are the PR card's Fix, word for word", () => {
    const s = prStatus(PR, [["build", "failed"], ["lint", "failed"], ["docs", "passed"]]);
    assert.equal(checksFixPrompt(s), fixPrompt(s));
    assert.match(checksFixPrompt(s), /^The checks on acme\/app#7 failed: build, lint\. .* push the fix to fix\/7/);
  });

  it("formatFailureSummary & checksWakePrompt: compact failing-step summary with capped excerpt and retained error line", () => {
    // No logs attached: summary is empty and wake prompt is unchanged.
    const plain = prStatus(PR, [["build", "failed"]]);
    assert.equal(formatFailureSummary(plain), "");
    assert.equal(checksWakePrompt([plain]), `${checksFixPrompt(plain)}\n${STRUT_SENT}`);

    // Bulky raw log (> 60 lines and > 4 KB): capped to <= WAKE_EXCERPT_MAX_LINES and <= WAKE_EXCERPT_MAX_BYTES, keeping failing step, error line, and log path.
    const bulky = [
      "##[group]Run npm ci",
      "added 900 packages",
      "##[endgroup]",
      "##[group]Run npm test",
      ...Array.from({ length: 150 }, (_, i) => `test noise line ${i}: ${"a".repeat(120)}`),
      "AssertionError: expected 401 to equal 200",
      "##[error]Process completed with exit code 1.",
      "Post job cleanup line",
    ].join("\n");
    const withBulkyLog: PrStatus = {
      ...plain,
      checks: [
        {
          name: "unit-tests",
          status: "failed",
          finishedAt: DONE,
          log: { path: "/data/artifacts/pr-checks/ci-logs/acme-app-7/unit-tests-11.log", lines: 160, end: bulky },
        },
      ],
    };
    const summary = formatFailureSummary(withBulkyLog);
    assert.ok(summary.includes("Failed check: unit-tests"));
    assert.ok(summary.includes("Failing step: npm test"));
    assert.ok(summary.includes("Log: /data/artifacts/pr-checks/ci-logs/acme-app-7/unit-tests-11.log (160 lines)"));
    assert.ok(summary.includes("AssertionError: expected 401 to equal 200"));
    assert.ok(summary.includes("##[error]Process completed with exit code 1."));
    assert.ok(!summary.includes("added 900 packages"), "earlier passing step excluded");
    assert.ok(!summary.includes("Post job cleanup line"), "post-error tail excluded");

    const fenced = /```\n([\s\S]*)\n```/.exec(summary)?.[1] ?? "";
    assert.ok(fenced.length > 0);
    assert.ok(fenced.split("\n").length <= WAKE_EXCERPT_MAX_LINES, `expected <= ${WAKE_EXCERPT_MAX_LINES} lines`);
    assert.ok(Buffer.byteLength(fenced, "utf8") <= WAKE_EXCERPT_MAX_BYTES, `expected <= ${WAKE_EXCERPT_MAX_BYTES} bytes`);

    // Wake prompt still starts with checksFixPrompt so inHand/made matching keeps working.
    const wake = checksWakePrompt([withBulkyLog]);
    assert.ok(wake.startsWith(checksFixPrompt(withBulkyLog)));
    assert.ok(wake.endsWith(STRUT_SENT));
  });

  it("formatFailureSummary caps total payload size across many failed checks and single huge error lines", () => {
    const checks: PrStatus["checks"] = Array.from({ length: 6 }, (_, i) => ({
      name: `shard-${i + 1}`,
      status: "failed" as const,
      finishedAt: DONE,
      log: {
        path: `/data/artifacts/pr-checks/ci-logs/acme-app-7/shard-${i + 1}.log`,
        lines: 500,
        step: `npm run test:shard-${i + 1}`,
        end: `##[error]failure in shard ${i + 1}: ${"z".repeat(5000)}`,
      },
    }));
    const summary = formatFailureSummary({ checks });
    assert.ok(Buffer.byteLength(summary, "utf8") <= WAKE_SUMMARY_MAX_BYTES + 200, `summary exceeded cap: ${Buffer.byteLength(summary, "utf8")} bytes`);
    assert.ok(summary.includes("Failed check: shard-1"));
    assert.ok(summary.includes("Failing step: npm run test:shard-1"));
    assert.ok(summary.includes("##[error]failure in shard 1:"));
    assert.ok(summary.includes("Log: /data/artifacts/pr-checks/ci-logs/acme-app-7/shard-1.log (500 lines)"));
  });
});

describe("pull request checks: a pass", () => {
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-pr-checks-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** A job on file, and a pass over it with everything outside stubbed:
   *  each pull request's state is `states[url]`, read as anyone (`read`
   *  stands in for one that throws). `launch` records each turn, or throws
   *  while `refuse` is set. */
  async function harness(o: { prs?: string[]; ids?: boolean; reporter?: PrChecksDeps["reporter"]; read?: PrChecksDeps["read"]; readLogs?: PrChecksDeps["readLogs"]; note?: PrChecksDeps["note"]; now?: () => number } = {}) {
    await jobsCapability(dir).recordRun("j-1", { workflow: "job", runId: "r-1", actor: "alice" });
    const states: Record<string, PrStatus> = {};
    const reads: string[] = [];
    const launches: Array<Parameters<PrChecksDeps["launch"]>[0]> = [];
    const warnings: string[] = [];
    const flags = { busy: false, refuse: false };
    const checks = createPrChecks({
      dataDir: dir,
      artifacts: async () => (o.prs ?? [PR]).map((url, i) => ({ kind: "pull_request", url, runId: "r-1", ...(o.ids || o.note ? { id: `pr-${i + 1}` } : {}) })),
      reporter: o.reporter ?? (async () => ({ conversation: "alice/c-1", actor: "alice", principal: "alice", model: "claude-sonnet-5-5" })),
      read: async (pr, who) => {
        reads.push(pr.url);
        return o.read ? o.read(pr, who) : states[pr.url]!;
      },
      ...(o.readLogs ? { readLogs: o.readLogs } : {}),
      busy: () => flags.busy,
      launch: async (l) => {
        if (flags.refuse) throw new Error("not now");
        launches.push(l);
        return `fix-${launches.length}`;
      },
      ...(o.now ? { now: o.now } : {}),
      ...(o.note ? { note: o.note } : {}),
      warn: (m) => void warnings.push(m),
    });
    const fixes = async () => (await readJobRecord(jobRoot(dir, "j-1")))?.prFixes;
    /** Another turn of the job, now (`recordRun` stamps it). */
    const turn = (runId: string) => jobsCapability(dir).recordRun("j-1", { workflow: "job", runId, actor: "alice" });
    return { checks, states, reads, launches, warnings, flags, fixes, turn };
  }

  it("the state of each pull request is in the pass's answer, by the job's artifact: open, merged or closed, none of a trial's", async () => {
    const h = await harness({ prs: [PR, PR2], ids: true });
    h.states[PR] = prStatus(PR, [["build", "passed"]], "merged");
    h.states[PR2] = prStatus(PR2, [["build", "passed"]]);
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 0, states: [{ job: "j-1", artifact: "pr-1", url: PR, state: "merged" }, { job: "j-1", artifact: "pr-2", url: PR2, state: "open" }] });
    // Beside one whose checks failed: the turn is sent as before.
    h.states[PR] = prStatus(PR, [["build", "failed"]], "closed");
    h.states[PR2] = prStatus(PR2, [["build", "failed"]]);
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 1, states: [{ job: "j-1", artifact: "pr-1", url: PR, state: "closed" }, { job: "j-1", artifact: "pr-2", url: PR2, state: "open" }] });

    const trial = await harness({ ids: true, reporter: async () => ({ conversation: "alice/c-1", actor: "alice", trial: { experiment: "e", case: "c" } }) as never });
    trial.states[PR] = prStatus(PR, [], "merged");
    assert.equal((await trial.checks.check()).states, undefined);
  });

  it("nothing while a check runs, when all passed, or once merged — and the PR is read again next pass", async () => {
    const h = await harness();
    for (const s of [prStatus(PR, [["build", "running"]]), prStatus(PR, [["build", "passed"]]), prStatus(PR, [["build", "failed"]], "merged")]) {
      h.states[PR] = s;
      assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 0 });
    }
    assert.equal(h.reads.length, 3);
    assert.equal(h.launches.length, 0);
    assert.equal(await h.fixes(), undefined);
  });

  it("every check done and one failed: ONE turn, as the person, naming the conversation, with the card's words; not again for that failure", async () => {
    const h = await harness();
    h.states[PR] = prStatus(PR, [["build", "failed"], ["lint", "passed"]]);
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 1 });
    assert.equal(h.launches.length, 1);
    const l = h.launches[0]!;
    assert.deepEqual(
      { job: l.job, workflow: l.workflow, conversation: l.conversation, actor: l.actor, principal: l.principal, model: l.model },
      { job: "j-1", workflow: "job", conversation: "alice/c-1", actor: "alice", principal: "alice", model: "claude-sonnet-5-5" },
    );
    assert.equal(l.prompt, `${fixPrompt(h.states[PR]!)}\n${STRUT_SENT}`);
    const fix = (await h.fixes())?.[PR];
    assert.equal(fix?.runId, "fix-1", "the mark names the turn");
    assert.equal(fix?.count, 1);

    // The same failure, read again: already in hand.
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 0 });
    assert.equal(h.launches.length, 1);
  });

  it("a failure after the fix (a re-run, a pushed fix) is a new one: another turn, at most PR_FIXES_MAX a PR, then not read again", async () => {
    const h = await harness();
    for (let n = 1; n <= PR_FIXES_MAX; n++) {
      // Each failure finishes after the turn sent for the last.
      h.states[PR] = prStatus(PR, [["build", "failed", n === 1 ? DONE : later(n * 1000)]]);
      assert.deepEqual(await h.checks.check({ url: PR }), { jobs: 1, sent: 1 }, `failure ${n}`);
      assert.equal((await h.fixes())?.[PR]?.count, n);
    }
    h.states[PR] = prStatus(PR, [["build", "failed", later(60_000)]]);
    const reads = h.reads.length;
    assert.deepEqual(await h.checks.check(), { jobs: 0, sent: 0 }, "spent: the next fix is a person's click");
    assert.equal(h.reads.length, reads, "a spent PR is not read again");
    assert.equal(h.launches.length, PR_FIXES_MAX);
  });

  it("a person's Fix on the card since the failure finished is the fix (peel#614): nothing sent; the re-run's failure after it gets one", async () => {
    const prompts: Record<string, string> = {};
    const h = await harness({ reporter: async (_rec, runId) => ({ conversation: "alice/c-1", actor: "alice", principal: "alice", ...(prompts[runId] ? { prompt: prompts[runId] } : {}) }) });
    h.states[PR] = prStatus(PR, [["build", "failed"]]);
    prompts["click"] = fixPrompt(h.states[PR]!);
    await h.turn("click");
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 0 });
    assert.equal(await h.fixes(), undefined, "a click spends none of the automatic ones");

    // Re-run, failed again, after the click's turn: the agent never saw it.
    h.states[PR] = prStatus(PR, [["build", "failed", later(5_000)]]);
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 1 });
  });

  it("a turn since the failure that was not told to fix it does not count; nor does a Fix from before it", async () => {
    const prompts: Record<string, string> = {};
    const h = await harness({ reporter: async (_rec, runId) => ({ conversation: "alice/c-1", actor: "alice", principal: "alice", ...(prompts[runId] ? { prompt: prompts[runId] } : {}) }) });
    const earlier = prStatus(PR, [["build", "failed"]]);
    prompts["old-click"] = fixPrompt(earlier);
    await h.turn("old-click");
    prompts["chat"] = "Rename the Mac row too.";
    await h.turn("chat");
    // This failure finished after both turns (a re-run with the same words).
    h.states[PR] = prStatus(PR, [["build", "failed", later(5_000)]]);
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 1 });
  });

  it("a mark from before the count is one fix; a failure with no time is in hand once marked", async () => {
    const h = await harness();
    await editPrFixes(jobRoot(dir, "j-1"), (f) => void (f[PR] = { at: DONE, runId: "old" }));
    h.states[PR] = prStatus(PR, [["build", "failed", later(1_000)]]);
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 1 });
    assert.equal((await h.fixes())?.[PR]?.count, 2);

    const s = prStatus(PR, [["build", "failed"]]);
    delete s.checks[0]!.finishedAt;
    h.states[PR] = s;
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 0 });
  });

  it("a job with a turn in flight is passed over, nothing taken; the next pass sends it", async () => {
    const h = await harness();
    h.states[PR] = prStatus(PR, [["build", "failed"]]);
    h.flags.busy = true;
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 0 });
    assert.equal(await h.fixes(), undefined, "nothing taken while busy");
    h.flags.busy = false;
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 1 });
  });

  it("a launch that is refused gives the mark back as it was, so the next pass tries again", async () => {
    const h = await harness();
    h.states[PR] = prStatus(PR, [["build", "failed"]]);
    h.flags.refuse = true;
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 0 });
    assert.equal(await h.fixes(), undefined, "given back");
    assert.equal(h.warnings.length, 1);
    h.flags.refuse = false;
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 1 });
    const first = (await h.fixes())?.[PR];

    h.states[PR] = prStatus(PR, [["build", "failed", later(1_000)]]);
    h.flags.refuse = true;
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 0 });
    assert.deepEqual((await h.fixes())?.[PR], first, "the earlier fix's mark, back");
  });

  it("two failing PRs on one job: one turn naming both, both marked", async () => {
    const h = await harness({ prs: [PR, PR2] });
    h.states[PR] = prStatus(PR, [["build", "failed"]]);
    h.states[PR2] = prStatus(PR2, [["test", "failed"]]);
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 1 });
    assert.equal(h.launches.length, 1);
    assert.equal(h.launches[0]!.prompt, [fixPrompt(h.states[PR]!), fixPrompt(h.states[PR2]!), STRUT_SENT].join("\n"));
    assert.deepEqual(Object.keys((await h.fixes()) ?? {}).sort(), [PR, PR2]);
  });

  it("a read the forge refuses (no token for the person), or a turn that woke no conversation: nothing sent; a refused read is warned once", async () => {
    const asWho: string[] = [];
    const noToken = await harness({
      read: async (_pr, who) => {
        asWho.push(who.principal ?? "");
        throw new Error("github_unauthorized: no token");
      },
    });
    await noToken.checks.check();
    await noToken.checks.check();
    assert.deepEqual(asWho, ["alice", "alice"], "read as the turn's person");
    assert.equal(noToken.launches.length, 0);
    assert.equal(noToken.warnings.length, 1, "once per process");
    assert.match(noToken.warnings[0]!, /not read for alice: github_unauthorized/);

    await rm(dir, { recursive: true, force: true });
    const nowhere = await harness({ reporter: async () => ({ actor: "alice", principal: "alice" }) });
    nowhere.states[PR] = prStatus(PR, [["build", "failed"]]);
    assert.deepEqual(await nowhere.checks.check(), { jobs: 0, sent: 0 });
    assert.equal(nowhere.reads.length, 0, "nowhere for the reply: not even read");
  });

  it("a job not used in a week is not read", async () => {
    const h = await harness({ now: () => Date.now() + 8 * DAY });
    h.states[PR] = prStatus(PR, [["build", "failed"]]);
    assert.deepEqual(await h.checks.check(), { jobs: 0, sent: 0 });
    assert.equal(h.reads.length, 0);
  });

  it("with a url, that PR alone; a url that is no pull request is refused", async () => {
    const h = await harness({ prs: [PR, PR2] });
    h.states[PR] = prStatus(PR, [["build", "passed"]]);
    h.states[PR2] = prStatus(PR2, [["build", "passed"]]);
    await h.checks.check({ url: `${PR2}/checks` });
    assert.deepEqual(h.reads, [PR2]);
    await assert.rejects(h.checks.check({ url: "https://example.com/pr/1" }), /not a pull request's URL/);
  });

  it("each read is told to `note`: the job, the artifact, what was read, and whether a job made the commit, in a turn told to fix it", async () => {
    const prompts: Record<string, string> = {};
    const notes: Array<[artifact: string, url: string, fixing?: boolean]> = [];
    const h = await harness({
      prs: [PR, PR2],
      reporter: async (_rec, runId) => ({ conversation: "alice/c-1", actor: "alice", principal: "alice", ...(prompts[runId] ? { prompt: prompts[runId] } : {}) }),
      note: async (r) => {
        assert.equal(r.job, "j-1");
        const made = await r.made(r.job);
        assert.equal(await r.made("no-such-job"), undefined);
        notes.push([r.artifact, r.status.url, ...(made ? [made.fixing] : [])] as (typeof notes)[number]);
      },
    });
    h.states[PR] = prStatus(PR, [["build", "passed"]]);
    h.states[PR2] = prStatus(PR2, [["build", "passed"]]);
    const root = jobRoot(dir, "j-1");
    const log = join(root, "app", ".git", "logs", "HEAD");
    /** A commit made in the checkout: its line in the log, and git's own object for it and its tree. */
    const committed = async (sha: string, inMs = 0) => {
      for (const [id, text] of [[sha, `commit 9\0tree ${"a".repeat(40)}\nparent ${"b".repeat(40)}\n\nx\n`], ["a".repeat(40), "tree 0\0"]] as const) {
        await mkdir(join(root, "app", ".git", "objects", id.slice(0, 2)), { recursive: true });
        await writeFile(join(root, "app", ".git", "objects", id.slice(0, 2), id.slice(2)), deflateSync(text));
      }
      await appendFile(log, `${"0".repeat(8)} ${sha} A <a@example.com> ${Math.floor((Date.now() + inMs) / 1000)} +0000\tcommit: x\n`);
    };
    await h.checks.check();
    assert.deepEqual(notes.splice(0), [["pr-1", PR], ["pr-2", PR2]], "no checkout, so nothing tells");

    await mkdir(join(log, ".."), { recursive: true });
    await touchJob(root, "j-1", { dir: join(root, "app"), cache: join(dir, "none.git"), ref: "main" });
    await committed("7".repeat(40));
    await h.checks.check();
    assert.deepEqual(notes.splice(0), [["pr-1", PR, false], ["pr-2", PR2]], "made in a turn told something else");

    // A person's Fix for the first, whose other checks failed then; and then another turn.
    prompts["click"] = fixPrompt(prStatus(PR, [["lint", "failed"]]));
    await h.turn("click");
    await writeFile(log, "");
    await committed("7".repeat(40), 1000);
    await committed("8".repeat(40), 1000);
    await h.checks.check();
    assert.deepEqual(notes.splice(0), [["pr-1", PR, true], ["pr-2", PR2, false]]);
    await new Promise((r) => setTimeout(r, 1100));
    await h.turn("next");
    await writeFile(log, "");
    await committed("7".repeat(40), 1000);
    await h.checks.check();
    assert.deepEqual(notes, [["pr-1", PR, false], ["pr-2", PR2]], "made in a later turn");
  });

  it("a trial's pull request is not noted; a note that fails is warned once and the pass goes on", async () => {
    let notes = 0;
    const note = async () => {
      notes++;
      throw new Error("the graph is away");
    };
    const h = await harness({ note });
    h.states[PR] = prStatus(PR, [["build", "running"]]);
    await h.checks.check();
    await h.checks.check();
    assert.equal(notes, 2);
    assert.equal(h.warnings.length, 1);
    assert.match(h.warnings[0]!, /the checks of .* were not kept: the graph is away/);
    h.states[PR] = prStatus(PR, [["build", "failed"]]);
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 1, states: [{ job: "j-1", artifact: "pr-1", url: PR, state: "open" }] });

    const trial = await harness({ note, reporter: async () => ({ conversation: "alice/c-1", actor: "alice", principal: "alice", trial: true }) });
    trial.states[PR] = prStatus(PR, [["build", "failed"]]);
    await trial.checks.check();
    assert.equal(notes, 3, "the trial's is not told");
  });

  it("a call while a pass runs gets that pass and starts nothing", async () => {
    const h = await harness();
    h.states[PR] = prStatus(PR, [["build", "running"]]);
    const [a, b] = await Promise.all([h.checks.check(), h.checks.check({ url: PR })]);
    assert.deepEqual(a, b);
    assert.equal(h.reads.length, 1);
  });

  it("readLogs runs only when waking a job on failure, includes compact failing-step summary, and falls back gracefully if log fetch throws", async () => {
    const logReads: string[] = [];
    let failLogs = false;
    const h = await harness({
      readLogs: async (pr) => {
        logReads.push(pr.url);
        if (failLogs) throw new Error("actions api down");
        const base = h.states[pr.url]!;
        return {
          ...base,
          checks: base.checks.map((c) =>
            c.status === "failed"
              ? {
                  ...c,
                  log: {
                    path: "/data/artifacts/pr-checks/ci-logs/acme-app-7/build-11.log",
                    lines: 420,
                    step: "npm run typecheck",
                    end: "src/index.ts(12,5): error TS2322\n##[error]Process completed with exit code 2.",
                  },
                }
              : c,
          ),
        };
      },
    });
    // Passing PR: readLogs is never called.
    h.states[PR] = prStatus(PR, [["build", "passed"]]);
    await h.checks.check();
    assert.deepEqual(logReads, []);

    // Failed PR: readLogs runs once and prompt includes compact summary + log path.
    h.states[PR] = prStatus(PR, [["build", "failed"]]);
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 1 });
    assert.deepEqual(logReads, [PR]);
    const p1 = h.launches[0]!.prompt;
    assert.ok(p1.startsWith(fixPrompt(h.states[PR]!)));
    assert.ok(p1.includes("Failed check: build"));
    assert.ok(p1.includes("Failing step: npm run typecheck"));
    assert.ok(p1.includes("Log: /data/artifacts/pr-checks/ci-logs/acme-app-7/build-11.log (420 lines)"));
    assert.ok(p1.includes("error TS2322"));
    assert.ok(p1.endsWith(STRUT_SENT));

    // Next failure when readLogs throws: wake still fires with the plain fix prompt.
    failLogs = true;
    h.states[PR] = prStatus(PR, [["build", "failed", later(2000)]]);
    assert.deepEqual(await h.checks.check(), { jobs: 1, sent: 1 });
    assert.equal(h.launches[1]!.prompt, `${fixPrompt(h.states[PR]!)}\n${STRUT_SENT}`);
  });
});

describe("the job/pr-checks step", () => {
  it("runs the server's check, passing the url alone; with no server, it says what it needs", async () => {
    const calls: unknown[] = [];
    const ctx = { services: { prChecks: { check: async (o: unknown) => (calls.push(o), { jobs: 2, sent: 1 }) } } } as never;
    assert.deepEqual(await prChecksStep.run({ url: PR }, ctx), { jobs: 2, sent: 1 });
    assert.deepEqual(await prChecksStep.run({}, ctx), { jobs: 2, sent: 1 });
    assert.deepEqual(calls, [{ url: PR }, {}]);
    await assert.rejects(prChecksStep.run({}, { services: {} } as never), /needs the server's pull request checks/);
  });
});

describe("pull request checks through a whole strut", () => {
  let dir = "";
  const realFetch = globalThis.fetch;
  const saved: Record<string, string | undefined> = {};
  const ENV = ["GITHUB_TOKEN", "STRUT_API_KEY", "STRUT_PEER_KEY"];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-pr-checks-e2e-"));
    for (const k of ENV) saved[k] = process.env[k];
    process.env["GITHUB_TOKEN"] = "gh-test-token";
    delete process.env["STRUT_API_KEY"];
    process.env["STRUT_PEER_KEY"] = "pr-checks-peer-key";
  });
  afterEach(async () => {
    globalThis.fetch = realFetch;
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k]!;
    }
  });

  const until = async <T>(find: () => T | undefined | Promise<T | undefined>, what: string): Promise<T> => {
    for (let i = 0; i < 1500; i++) {
      const v = await find();
      if (v !== undefined) return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`${what} never happened`);
  };

  it("a job turn that delivered a PR whose build failed gets one fix turn, as its person, naming its conversation; the job keeps the mark", async () => {
    // GitHub's API, answered here: #7 is open, its one check failed.
    const githubCalls: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://api.github.com/")) return realFetch(input, init);
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      githubCalls.push({ url, auth: headers.get("authorization") });
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      const path = new URL(url).pathname;
      if (path === "/repos/acme/app/pulls/7") {
        return json({ html_url: PR, number: 7, title: "Fix it", state: "open", draft: false, merged: false, mergeable: true, user: { login: "bob" }, head: { ref: "fix/7", sha: "sha7" }, base: { ref: "main" } });
      }
      if (path === "/repos/acme/app/commits/sha7/check-runs") {
        return json({ total_count: 1, check_runs: [{ id: 11, name: "build", status: "completed", conclusion: "failure", completed_at: DONE, html_url: "https://github.com/acme/app/runs/11", app: { slug: "github-actions" } }] });
      }
      if (path === "/repos/acme/app/commits/sha7/status") return json({ state: "failure", statuses: [] });
      return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const strut = await createStrut({
      workspace: new WorkspaceManager(dir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false,
      builder: false,
      autoResume: false,
      orchestrator: false,
      resolveActor: (c) => c.req.header("x-test-actor"),
    });
    // A stand-in job: its turn delivers the pull request it was told about.
    await strut.workspace.publishWorkflow("job", "v1", {
      steps: [{ id: "result", type: "pack", config: { text: "{{ input.prompt }}", artifacts: [{ id: "pr", kind: "pull_request", title: "Fix it", url: PR }] } }],
    });
    const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await strut.app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as any };
    };
    const ended = (runId: string) =>
      until(async () => ((await strut.store.getRunEvents("job", runId)).some((e) => e.type === "run.end") ? true : undefined), `run ${runId}'s end`);

    const launched = await post("/workflows/job/run", { job: "j-1", input: { prompt: "make the fix" }, conversation: "bob/c-1", wake: true }, { "x-test-actor": "bob" });
    assert.equal(launched.status, 202, JSON.stringify(launched.body));
    await ended(launched.body.runId);

    const first = await post("/steps/job%2Fpr-checks/run", { config: {} });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(first.body.output ?? first.body, { jobs: 1, sent: 1 });
    assert.ok(githubCalls.length >= 3, "the PR, its check runs, its statuses");
    assert.ok(githubCalls.every((c) => c.auth === "token gh-test-token"), "read with the token for github.com");

    const rec = await until(async () => {
      const r = await readJobRecord(jobRoot(strut.dataDir, "j-1"));
      return r?.runs?.length === 2 && r.prFixes?.[PR]?.runId ? r : undefined;
    }, "the fix turn on the job");
    const fixRun = rec.runs![1]!.runId;
    assert.equal(rec.prFixes![PR]!.runId, fixRun);
    await ended(fixRun);
    const start = (await strut.store.getRunEvents("job", fixRun)).find((e) => e.type === "run.start")!;
    assert.equal((start.input as { prompt?: string }).prompt, `The checks on acme/app#7 failed: build. Find out why, fix it, and push the fix to fix/7 — the same pull request.\n${STRUT_SENT}`);
    assert.equal(start.conversation, "bob/c-1", "its end goes to the conversation the turn that opened it woke");
    assert.equal(start.wakeAsked, true);
    assert.equal(start.actor, "bob", "as the person who ran that turn");

    const again = await post("/steps/job%2Fpr-checks/run", { config: {} });
    assert.deepEqual(again.body.output ?? again.body, { jobs: 1, sent: 0 }, "once per failure: the fix turn, told it, started since");

    // A job another strut's turn started: its fix turn is no more a person's than that turn was.
    assert.equal(start.unknownActor, undefined);
    await strut.workspace.publishWorkflow("turn", "v1", { peer: true, input: { session: { type: "string" } }, steps: [{ id: "start", type: "job/start", config: { prompt: "make the fix", title: "Fix it" } }] });
    const turn = await post("/workflows/turn/run", { input: { session: "eve/c-1" } }, { authorization: "Bearer pr-checks-peer-key", "x-test-actor": "eve" });
    assert.equal(turn.status, 202, JSON.stringify(turn.body));
    const theirs = async () => {
      const starts = await Promise.all((await strut.store.listRuns("job")).map((id) => strut.store.getRunStart("job", id)));
      return starts.filter((s) => s?.actor === "eve");
    };
    await ended((await until(async () => (await theirs())[0], "the job the turn started"))!.runId);
    assert.deepEqual((await post("/steps/job%2Fpr-checks/run", { config: {} })).body.output, { jobs: 2, sent: 1 });
    const both = await until(async () => ((await theirs()).length === 2 ? theirs() : undefined), "its fix turn");
    assert.deepEqual(both.map((s) => [s!.conversation ?? s!.startedBy!.session, s!.unknownActor]), [["eve/c-1", true], ["eve/c-1", true]]);
    await ended(both.find((s) => s!.conversation)!.runId);
  });

  it("when Actions logs are available, the wake turn gets a compact failing-step summary and saved log path instead of bulky raw logs", async () => {
    const rawLog = [
      "2026-11-26T09:10:00.0Z ##[group]Run npm ci",
      ...Array.from({ length: 120 }, (_, i) => `2026-11-26T09:10:01.0Z install noise ${i}`),
      "2026-11-26T09:10:02.0Z ##[endgroup]",
      "2026-11-26T09:10:03.0Z ##[group]Run npm test",
      "2026-11-26T09:10:04.0Z ##[endgroup]",
      ...Array.from({ length: 80 }, (_, i) => `2026-11-26T09:10:05.0Z test output ${i}: ${"y".repeat(80)}`),
      "2026-11-26T09:10:06.0Z not ok 12 - expected 200, got 500",
      "2026-11-26T09:10:07.0Z ##[error]Process completed with exit code 1.",
      "2026-11-26T09:10:08.0Z Post job cleanup",
      "",
    ].join("\n");
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://api.github.com/")) return realFetch(input, init);
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      const path = new URL(url).pathname;
      if (path === "/repos/acme/app/pulls/7") {
        return json({ html_url: PR, number: 7, title: "Fix it", state: "open", draft: false, merged: false, mergeable: true, user: { login: "bob" }, head: { ref: "fix/7", sha: "sha7" }, base: { ref: "main" } });
      }
      if (path === "/repos/acme/app/commits/sha7/check-runs") {
        return json({ total_count: 1, check_runs: [{ id: 11, name: "build", status: "completed", conclusion: "failure", completed_at: DONE, html_url: "https://github.com/acme/app/runs/11", app: { slug: "github-actions" } }] });
      }
      if (path === "/repos/acme/app/commits/sha7/status") return json({ state: "failure", statuses: [] });
      if (path === "/repos/acme/app/actions/jobs/11/logs") {
        return new Response(rawLog, { status: 200, headers: { "content-type": "text/plain" } });
      }
      return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const strut = await createStrut({
      workspace: new WorkspaceManager(dir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false,
      builder: false,
      autoResume: false,
      orchestrator: false,
      resolveActor: (c) => c.req.header("x-test-actor"),
    });
    await strut.workspace.publishWorkflow("job", "v1", {
      steps: [{ id: "result", type: "pack", config: { text: "{{ input.prompt }}", artifacts: [{ id: "pr", kind: "pull_request", title: "Fix it", url: PR }] } }],
    });
    const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await strut.app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as any };
    };
    const ended = (runId: string) =>
      until(async () => ((await strut.store.getRunEvents("job", runId)).some((e) => e.type === "run.end") ? true : undefined), `run ${runId}'s end`);

    const launched = await post("/workflows/job/run", { job: "j-log", input: { prompt: "make the fix" }, conversation: "bob/c-1", wake: true }, { "x-test-actor": "bob" });
    assert.equal(launched.status, 202, JSON.stringify(launched.body));
    await ended(launched.body.runId);

    const pass = await post("/steps/job%2Fpr-checks/run", { config: {} });
    assert.equal(pass.status, 200, JSON.stringify(pass.body));
    assert.deepEqual(pass.body.output ?? pass.body, { jobs: 1, sent: 1 });

    const rec = await until(async () => {
      const r = await readJobRecord(jobRoot(strut.dataDir, "j-log"));
      return r?.runs?.length === 2 && r.prFixes?.[PR]?.runId ? r : undefined;
    }, "the fix turn with log summary");
    const fixRun = rec.runs![1]!.runId;
    await ended(fixRun);
    const start = (await strut.store.getRunEvents("job", fixRun)).find((e) => e.type === "run.start")!;
    const prompt = (start.input as { prompt?: string }).prompt ?? "";
    assert.ok(prompt.startsWith("The checks on acme/app#7 failed: build. Find out why, fix it, and push the fix to fix/7 — the same pull request."));
    assert.ok(prompt.includes("Failed check: build"));
    assert.ok(prompt.includes("Failing step: npm test"));
    assert.ok(prompt.includes("ci-logs/acme-app-7/build-11.log"));
    assert.ok(prompt.includes("not ok 12 - expected 200, got 500"));
    assert.ok(prompt.includes("##[error]Process completed with exit code 1."));
    assert.ok(!prompt.includes("install noise 0"), "earlier passing step is omitted");
    assert.ok(!prompt.includes("Post job cleanup"), "post-error cleanup is omitted");
    assert.ok(Buffer.byteLength(prompt, "utf8") < Buffer.byteLength(rawLog, "utf8"), "wake prompt is smaller than raw log");
    assert.ok(prompt.endsWith(STRUT_SENT));
  });
});
