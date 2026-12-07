/**
 * git/compare: what one commit has that another lacks, against repositories
 * served over http on this machine (src/test-util/git-remote.ts), which
 * record the token each request carried.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { standardServices } from "../../../capabilities.js";
import { flow, step, type RunEvent, type StepRegistry } from "../../../core.js";
import { gitSecretOf, STRUT_GIT_HOSTS } from "../../../git-hosts.js";
import { runWorkflow } from "../../../runner.js";
import { serveGit, type GitServer } from "../../../test-util/git-remote.js";
import { cachePath, parseRepo } from "./_shared.js";
import checkout from "./checkout.js";
import compare, { commitsCachePath, parseLog } from "./compare.js";

const GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
/** What git says, exit code and all: for a config key that may be absent. */
function gitSays(cwd: string, ...args: string[]): { code: number | null; out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { code: r.status, out: r.stdout.trim() };
}

interface Commit {
  commit: string;
  subject: string;
  body?: string;
  date: string;
  merge: boolean;
}
interface Pair {
  base: string;
  head: string;
  baseCommit?: string;
  headCommit?: string;
  ahead?: Commit[];
  aheadCount?: number;
  behindCount?: number;
  truncated?: boolean;
  problem?: string;
}

describe("parseLog", () => {
  it("reads each commit's subject, the first line of its body, its date and whether it merges, each capped", () => {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    const out =
      `\x1e${a}\x00${b} ${"c".repeat(40)}\x002026-12-06T17:44:17-08:00\x00Merge pull request #7 from acme/feature\x00\n  \nAdd a widget\nmore\n\n` +
      `\x1e${b}\x00${"d".repeat(40)}\x002026-12-05T01:00:00+00:00\x00${"x".repeat(400)}\x00\n`;
    assert.deepEqual(parseLog(out), [
      { commit: a, subject: "Merge pull request #7 from acme/feature", body: "Add a widget", date: "2026-12-06T17:44:17-08:00", merge: true },
      { commit: b, subject: "x".repeat(300), date: "2026-12-05T01:00:00+00:00", merge: false },
    ]);
    assert.deepEqual(parseLog(""), []);
  });
});

describe("git/compare against repositories served over http", () => {
  const TOKEN = "lab-token-SENTINEL-7c2a";
  let root: string;
  let dataDir: string;
  let repos: string;
  let seed: string;
  /** one: the first commit; f1: a branch's; m1: its merge (pull request #7);
   *  h1: a hotfix off m1; s1: a squash merge on main after m1; g1: a commit
   *  on no branch or tag of the remote. */
  const c: Record<"one" | "f1" | "m1" | "h1" | "s1" | "g1", string> = { one: "", f1: "", m1: "", h1: "", s1: "", g1: "" };
  let open: GitServer;
  let priv: GitServer;
  const widgets = (s: GitServer) => `${s.url}/acme/widgets.git`;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-compare-"));
    dataDir = join(root, "data");
    repos = join(root, "repos");
    seed = join(root, "seed");
    await mkdir(seed, { recursive: true });
    git(seed, "init", "--quiet", "-b", "main");
    await writeFile(join(seed, "README.md"), "# widgets\n");
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "one");
    c.one = git(seed, "rev-parse", "HEAD");
    git(seed, "branch", "stable");
    git(seed, "tag", "v1.0.0");
    git(seed, "checkout", "--quiet", "-b", "feature");
    await writeFile(join(seed, "widget.txt"), "a widget\n");
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "add widget");
    c.f1 = git(seed, "rev-parse", "HEAD");
    git(seed, "checkout", "--quiet", "main");
    git(seed, "merge", "--quiet", "--no-ff", "feature", "-m", "Merge pull request #7 from acme/feature", "-m", "Add a widget", "-m", "It does widget things.");
    c.m1 = git(seed, "rev-parse", "HEAD");
    git(seed, "tag", "-a", "v1.1.0", "-m", "a release");
    // A tag named as a branch is: the branch wins.
    git(seed, "tag", "stable", c.m1);
    git(seed, "checkout", "--quiet", "-b", "hotfix");
    await writeFile(join(seed, "widget.txt"), "a fixed widget\n");
    git(seed, "commit", "--quiet", "-am", "hotfix");
    c.h1 = git(seed, "rev-parse", "HEAD");
    git(seed, "checkout", "--quiet", "main");
    await writeFile(join(seed, "README.md"), "# widgets, fixed\n");
    git(seed, "commit", "--quiet", "-am", "Fix the thing (#8)");
    c.s1 = git(seed, "rev-parse", "HEAD");
    git(seed, "checkout", "--quiet", "-b", "gone");
    await writeFile(join(seed, "gone.txt"), "gone\n");
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "gone");
    c.g1 = git(seed, "rev-parse", "HEAD");
    git(seed, "checkout", "--quiet", "main");

    // widgets filters (as GitHub and GitLab do); plain does not.
    for (const [name, filters] of [
      ["widgets", true],
      ["plain", false],
    ] as const) {
      const bare = join(repos, "acme", `${name}.git`);
      git(root, "init", "--quiet", "--bare", "-b", "main", bare);
      if (filters) git(bare, "config", "uploadpack.allowFilter", "true");
      git(seed, "push", "--quiet", bare, "refs/heads/main", "refs/heads/stable", "refs/heads/hotfix", "refs/heads/gone", "--tags");
      git(bare, "update-ref", "-d", "refs/heads/gone"); // g1 is on no branch or tag now
    }
    open = await serveGit(repos);
    priv = await serveGit(repos, { token: TOKEN });
  });
  after(async () => {
    await Promise.all([open.close(), priv.close()]);
    await rm(root, { recursive: true, force: true });
  });

  const services = (secrets: Record<string, string>, hosts: GitServer[] = []) =>
    standardServices({ secretsSource: secrets, dataDir, gitSecret: gitSecretOf([...STRUT_GIT_HOSTS, ...hosts.map((s) => ({ host: s.host, secret: "LAB_TOKEN" }))]) });
  const registry = { "git/compare": compare, "git/checkout": checkout } as StepRegistry;
  const run = async (type: string, config: Record<string, unknown>, bag = services({})) => {
    const events: RunEvent[] = [];
    const res = await runWorkflow(flow("t", { input: z.object({}), steps: [step("s", type, config)] }), {}, registry, { services: bag, onEvent: (e) => void events.push(e) });
    return { res, said: JSON.stringify([res, events]) };
  };
  const compared = async (config: Record<string, unknown>, bag = services({})) => {
    const { res, said } = await run("git/compare", config, bag);
    assert.equal(res.status, "success", res.error?.message);
    return { pairs: (res.output as { pairs: Pair[] }).pairs, said };
  };

  it("lists a merged pull request as one entry, its merge's subject and body, and a squash with no body", async () => {
    const { pairs } = await compared({ repo: widgets(open), pairs: [{ base: c.one, head: "main" }] });
    const [p] = pairs;
    assert.equal(p!.baseCommit, c.one);
    assert.equal(p!.headCommit, c.s1);
    assert.deepEqual(
      p!.ahead!.map(({ date, ...rest }) => (assert.match(date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d([+-]\d\d:\d\d|Z)$/), rest)),
      [
        { commit: c.s1, subject: "Fix the thing (#8)", merge: false },
        { commit: c.m1, subject: "Merge pull request #7 from acme/feature", body: "Add a widget", merge: true },
      ],
      "first parent only: the branch's own commit is not listed",
    );
    assert.equal(p!.aheadCount, 2);
    assert.equal(p!.behindCount, 0);
    assert.equal(p!.truncated, undefined);
    assert.equal(p!.problem, undefined);
  });

  it("counts each way: behind, diverged, and equal commits", async () => {
    const { pairs } = await compared({
      repo: widgets(open),
      pairs: [
        { base: "main", head: c.one },
        { base: "main", head: "hotfix" },
        { base: "main", head: "main" },
        { base: c.s1, head: "main" },
      ],
    });
    const [behind, diverged, same, sameBySha] = pairs;
    assert.deepEqual(behind!.ahead, []);
    assert.equal(behind!.aheadCount, 0);
    assert.equal(behind!.behindCount, 2);
    assert.deepEqual(diverged!.ahead!.map((x) => x.subject), ["hotfix"]);
    assert.equal(diverged!.aheadCount, 1);
    assert.equal(diverged!.behindCount, 1, "main has the squash that hotfix lacks");
    for (const p of [same, sameBySha]) {
      assert.deepEqual(p!.ahead, []);
      assert.equal(p!.aheadCount, 0);
      assert.equal(p!.behindCount, 0);
    }
  });

  it("takes branches, tags and commits for base and head, a branch winning over a tag of the same name", async () => {
    const { pairs } = await compared({
      repo: widgets(open),
      pairs: [
        { base: "v1.0.0", head: "v1.1.0" },
        { base: c.one.slice(0, 7), head: c.m1 },
        { base: "stable", head: "main" },
      ],
    });
    assert.deepEqual(
      pairs.map((p) => [p.base, p.head, p.baseCommit, p.headCommit, p.aheadCount]),
      [
        ["v1.0.0", "v1.1.0", c.one, c.m1, 1],
        [c.one.slice(0, 7), c.m1, c.one, c.m1, 1],
        ["stable", "main", c.one, c.s1, 2],
      ],
      "an annotated tag is its commit; the branch stable is the first commit, not the tag stable",
    );
  });

  it("lists at most limit, and says it is truncated", async () => {
    const { pairs } = await compared({ repo: widgets(open), pairs: [{ base: c.one, head: "main" }], limit: 1 });
    assert.deepEqual(pairs[0]!.ahead!.map((x) => x.commit), [c.s1]);
    assert.equal(pairs[0]!.aheadCount, 2);
    assert.equal(pairs[0]!.truncated, true);
  });

  it("asks the remote for a commit on no branch or tag by its id; one the remote lacks is that pair's problem, and the others answer", async () => {
    const lacks = "0123456789abcdef0123456789abcdef01234567";
    const { pairs } = await compared({
      repo: widgets(open),
      pairs: [
        { base: "main", head: lacks },
        { base: "nothing-here", head: "main" },
        { base: c.m1, head: c.g1 },
        { base: c.one, head: "main" },
      ],
    });
    assert.deepEqual(pairs[0], { base: "main", head: lacks, baseCommit: c.s1, problem: `no branch, tag or commit "${lacks}" in ${widgets(open)}` });
    assert.deepEqual(pairs[1], { base: "nothing-here", head: "main", headCommit: c.s1, problem: `no branch, tag or commit "nothing-here" in ${widgets(open)}` });
    assert.deepEqual(pairs[2]!.ahead!.map((x) => x.subject), ["gone", "Fix the thing (#8)"], "fetched by its id");
    assert.equal(pairs[2]!.headCommit, c.g1);
    const objects = gitSays(commitsCachePath(dataDir, parseRepo(widgets(open))), "rev-list", "--objects", "--missing=print", "--no-walk", c.g1);
    assert.ok(objects.out.split("\n").includes(`?${git(seed, "rev-parse", `${c.g1}^{tree}`)}`), "its tree left out: git fetched no tree on its own");
    assert.equal(pairs[3]!.aheadCount, 2);
  });

  it("refuses a name git would read as an option, or as anything but a ref or a commit", async () => {
    for (const name of ["--upload-pack=touch /tmp/x", "main:README.md", "main~1"]) {
      const { res } = await run("git/compare", { repo: widgets(open), pairs: [{ base: name, head: "main" }] });
      assert.equal(res.status, "error", name);
      assert.match(res.error!.message, /never starting with -/);
    }
  });

  it("fetches the commits without their files into a cache of its own, and answers the same from a remote that does not filter", async () => {
    const cache = commitsCachePath(dataDir, parseRepo(widgets(open)));
    assert.equal(gitSays(cache, "config", "remote.origin.partialclonefilter").out, "tree:0");
    assert.ok(gitSays(cache, "rev-list", "--objects", "--missing=print", "--no-walk", c.m1).out.split("\n").includes(`?${git(seed, "rev-parse", `${c.m1}^{tree}`)}`), "no trees");
    assert.equal(existsSync(cachePath(dataDir, parseRepo(widgets(open)))), false, "never git/checkout's cache");

    const ask = { pairs: [{ base: c.one, head: "main" }, { base: "main", head: "hotfix" }] };
    const filtered = await compared({ repo: widgets(open), ...ask });
    const plain = await compared({ repo: `${open.url}/acme/plain.git`, ...ask });
    assert.deepEqual(plain.pairs, filtered.pairs);
  });

  it("asks a private one with the run's token for its host, the token in no output, event, error or cache", async () => {
    const { pairs, said } = await compared({ repo: widgets(priv), pairs: [{ base: c.one, head: "main" }] }, services({ LAB_TOKEN: TOKEN }, [priv]));
    assert.equal(pairs[0]!.aheadCount, 2);
    assert.ok(priv.seen.some((r) => r.password === TOKEN), "git sent it, to its host");
    assert.ok(!said.includes(TOKEN));
    assert.ok(!gitSays(commitsCachePath(dataDir, parseRepo(widgets(priv))), "config", "--list").out.includes(TOKEN));

    const missing = await run("git/compare", { repo: `${open.url}/acme/nothing.git`, pairs: [{ base: "main", head: "main" }] });
    assert.match(missing.res.error!.message, /^remote_not_found: no repository at /);
  });

  it("fetches as the run's person every time: no token is remote_denied, though another person's run cached the repository", async () => {
    const cache = commitsCachePath(dataDir, parseRepo(widgets(priv)));
    assert.ok(existsSync(join(cache, "HEAD")), "the run with the token cached it");
    const { res, said } = await run("git/compare", { repo: widgets(priv), pairs: [{ base: c.one, head: "main" }] }, services({}, [priv]));
    assert.equal(res.status, "error");
    assert.match(res.error!.message, /^remote_denied: .* asks for a credential — it is private, or there is no repository there — and this run has no token for its host$/);
    assert.ok(!said.includes("Fix the thing"), "no subject from the cache");
  });

  it("never turns git/checkout's cache into a partial clone: a later checkout still fetches every file", async () => {
    const bare = join(repos, "acme", "gadgets.git");
    git(root, "init", "--quiet", "--bare", "-b", "main", bare);
    git(bare, "config", "uploadpack.allowFilter", "true");
    git(seed, "push", "--quiet", bare, "refs/heads/main");
    const repo = `${open.url}/acme/gadgets.git`;

    const first = await run("git/checkout", { repo });
    assert.equal(first.res.status, "success", first.res.error?.message);
    await compared({ repo, pairs: [{ base: c.one, head: "main" }] });

    const work = join(root, "gadgets-work");
    git(root, "clone", "--quiet", bare, work);
    await writeFile(join(work, "new.txt"), "new\n");
    git(work, "add", "-A");
    git(work, "commit", "--quiet", "-m", "new");
    const added = git(work, "rev-parse", "HEAD");
    git(work, "push", "--quiet", "origin", "main");

    const again = await run("git/checkout", { repo });
    assert.equal(again.res.status, "success", again.res.error?.message);
    assert.equal((again.res.output as { sha: string }).sha, added);
    const cache = cachePath(dataDir, parseRepo(repo));
    assert.equal(gitSays(cache, "config", "--get", "remote.origin.promisor").code, 1, "no remote.origin.promisor");
    assert.equal(gitSays(cache, "config", "--get", "remote.origin.partialclonefilter").code, 1, "no partialclonefilter");
    const objects = gitSays(cache, "rev-list", "--objects", "--missing=print", added);
    assert.equal(objects.code, 0);
    assert.ok(!objects.out.split("\n").some((l) => l.startsWith("?")), "nothing missing");
  });
});
