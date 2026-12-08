/**
 * git/move-branch: moving a remote's branch to a commit it has, against
 * repositories served over http on this machine (src/test-util/git-remote.ts),
 * which take pushes and record the token each request carried.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { standardServices } from "../../../capabilities.js";
import { gitSecretOf, STRUT_GIT_HOSTS } from "../../../git-hosts.js";
import { RUN_STEP_FLOW } from "../../../run-step.js";
import { serveGit, type GitServer } from "../../../test-util/git-remote.js";
import { parseRepo } from "./_shared.js";
import { commitsCachePath } from "./compare.js";
import move from "./move-branch.js";

const GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

describe("git/move-branch against repositories served over http", () => {
  const TOKEN = "lab-token-SENTINEL-41d9";
  let root: string;
  let dataDir: string;
  let repos: string;
  /** one: main's first commit, where stable starts; two: adds a workflow;
   *  three: main's head; lost: on no branch or tag of the remote. */
  const c: Record<"one" | "two" | "three" | "lost", string> = { one: "", two: "", three: "", lost: "" };
  let server: GitServer;
  const url = (name: string) => `${server.url}/acme/${name}.git`;
  const stableOf = (name: string) => git(join(repos, "acme", `${name}.git`), "rev-parse", "refs/heads/stable");

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-move-branch-"));
    dataDir = join(root, "data");
    repos = join(root, "repos");
    const seed = join(root, "seed");
    await mkdir(join(seed, ".github", "workflows"), { recursive: true });
    git(seed, "init", "--quiet", "-b", "main");
    await writeFile(join(seed, "README.md"), "# widgets\n");
    git(seed, "add", "README.md");
    git(seed, "commit", "--quiet", "-m", "one");
    c.one = git(seed, "rev-parse", "HEAD");
    git(seed, "branch", "stable");
    await writeFile(join(seed, ".github", "workflows", "ci.yml"), "on: push\n");
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "two: a workflow");
    c.two = git(seed, "rev-parse", "HEAD");
    await writeFile(join(seed, "widget.txt"), "a widget\n");
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "three");
    c.three = git(seed, "rev-parse", "HEAD");
    git(seed, "checkout", "--quiet", "-b", "gone");
    await writeFile(join(seed, "gone.txt"), "gone\n");
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "lost");
    c.lost = git(seed, "rev-parse", "HEAD");
    git(seed, "checkout", "--quiet", "main");
    for (const name of ["widgets", "guarded"]) {
      const bare = join(repos, "acme", `${name}.git`);
      git(root, "init", "--quiet", "--bare", "-b", "main", bare);
      git(bare, "config", "uploadpack.allowFilter", "true");
      git(seed, "push", "--quiet", bare, "refs/heads/main", "refs/heads/stable", "refs/heads/gone");
      git(bare, "update-ref", "-d", "refs/heads/gone"); // lost is on no branch or tag now
    }
    // guarded refuses every push as GitHub refuses a token that may not change the workflows.
    const hook = join(repos, "acme", "guarded.git", "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\necho \"refusing to allow a GitHub App to create or update workflow \\`.github/workflows/ci.yml\\` without \\`workflows\\` permission\" >&2\nexit 1\n");
    await chmod(hook, 0o755);
    server = await serveGit(repos, { token: TOKEN });
  });
  after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  const services = (token: string | undefined = TOKEN) =>
    standardServices({ secretsSource: token ? { LAB_TOKEN: token } : {}, dataDir, gitSecret: gitSecretOf([...STRUT_GIT_HOSTS, { host: server.host, secret: "LAB_TOKEN" }]) });
  /** An accepted proposal's run. */
  const accepted = (bag = services()) => ({ runId: "r1", workflow: "job", path: "job/003-agent", actor: "alice", proposal: { id: "p1", by: { workflow: "job", runId: "r0" } }, services: bag });
  const moved = (cfg: Record<string, unknown>, ctx: Record<string, unknown> = accepted()) => move.run(move.input.parse(cfg), ctx as never);

  it("moves the branch from the commit it was read at, forward and back, with the run's token and no files", async () => {
    const before = server.seen.length;
    assert.deepEqual(await moved({ repo: url("widgets"), branch: "stable", from: c.one, to: c.three }), { repo: url("widgets"), branch: "stable", from: c.one, to: c.three });
    assert.equal(stableOf("widgets"), c.three);
    const pushes = server.seen.slice(before).filter((s) => s.path.includes("git-receive-pack"));
    assert.ok(pushes.length > 0, "it pushed");
    assert.ok(
      pushes.every((s) => s.password === TOKEN || s.password === undefined),
      "the run's token, and no other",
    );
    assert.ok(server.seen.slice(before).some((s) => s.password === TOKEN));
    // From the commits-only cache: it never held the files it would have had to send.
    const cache = commitsCachePath(dataDir, parseRepo(url("widgets")));
    assert.notEqual(spawnSync("git", ["cat-file", "-e", `${c.three}^{tree}`], { cwd: cache, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } }).status, 0, "no tree in the cache");

    // A rollback is the same move with the commit it is at now.
    await moved({ repo: url("widgets"), branch: "stable", from: c.three.toUpperCase(), to: c.two });
    assert.equal(stableOf("widgets"), c.two);
  });

  it("a branch moved since it was read is refused, never overwritten", async () => {
    const at = stableOf("widgets");
    await assert.rejects(moved({ repo: url("widgets"), branch: "stable", from: c.one, to: c.three }), /^Error: branch_moved: stable is at [0-9a-f]{7} now, not [0-9a-f]{7} — read it again$/);
    assert.equal(stableOf("widgets"), at);
  });

  it("refuses the default branch, a branch the remote lacks, a commit on no branch or tag, and a name that is not a branch's", async () => {
    const at = stableOf("widgets");
    await assert.rejects(moved({ repo: url("widgets"), branch: "main", from: c.three, to: c.two }), /^Error: move_refused: main is .*'s default branch/);
    await assert.rejects(moved({ repo: url("widgets"), branch: "nope", from: c.one, to: c.two }), /^Error: move_refused: .* has no branch nope$/);
    await assert.rejects(moved({ repo: url("widgets"), branch: "stable", from: at, to: c.lost }), /^Error: move_refused: [0-9a-f]{7} is on no branch or tag of /);
    await assert.rejects(moved({ repo: url("widgets"), branch: "st..able", from: at, to: c.two }), /^Error: move_refused: "st\.\.able" is not a branch name$/);
    assert.throws(() => move.input.parse({ repo: url("widgets"), branch: "-f", from: at, to: c.two }), /never starting with -/);
    assert.throws(() => move.input.parse({ repo: url("widgets"), branch: "stable", from: "abc1234", to: c.two }), /a full commit id/);
    assert.equal(stableOf("widgets"), at);
  });

  it("only a person moves one: an accepted proposal or an admin's click, never an agent's own call", async () => {
    const at = stableOf("widgets");
    const to = at === c.two ? c.three : c.two;
    const cfg = { repo: url("widgets"), branch: "stable", from: at, to };
    const app = { name: "stadeum/code", version: "0.12.0", admin: true as const };
    const page = (over: Record<string, unknown> = {}) => ({ runId: "r2", workflow: RUN_STEP_FLOW, path: `${RUN_STEP_FLOW}/git/move-branch`, app, actor: "alice", services: services(), ...over });
    const before = server.seen.length;
    for (const [what, ctx] of [
      ["an agent's tool call", { runId: "r3", workflow: "job", path: "job/003-agent", actor: "alice", agentTool: true, services: services() }],
      ["a workflow's step", { runId: "r3", workflow: "job", path: "job/003-agent", actor: "alice", services: services() }],
      ["a member's page", page({ app: { name: app.name, version: app.version } })],
      ["an admin's preview", page({ app: { ...app, version: "preview-0123456789ab" } })],
    ] as const) {
      await assert.rejects(moved(cfg, ctx), /git\/move-branch is a person's act/, what);
    }
    assert.equal(server.seen.length, before, "nothing refused reached the remote");
    assert.equal(stableOf("widgets"), at);
    await moved(cfg, page());
    assert.equal(stableOf("widgets"), to, "an admin's click moves it");
  });

  it("says plainly when the token may not change the workflows, and when there is no token", async () => {
    await assert.rejects(
      moved({ repo: url("guarded"), branch: "stable", from: c.one, to: c.three }),
      /^Error: no_workflow_permission: moving stable to [0-9a-f]{7} changes .*guarded\.git's workflows, and the token may not: a GitHub App needs the Workflows permission/,
    );
    assert.equal(stableOf("guarded"), c.one);
    await assert.rejects(moved({ repo: url("guarded"), branch: "stable", from: c.one, to: c.three }, accepted(services(""))), /^Error: remote_denied: /);
  });
});
