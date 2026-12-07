/**
 * git/remote-refs: a remote's branches and tags, against repositories served
 * over http on this machine (src/test-util/git-remote.ts), which record the
 * token each request carried.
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
import remoteRefs, { parseRefs } from "./remote-refs.js";

const GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

describe("parseRefs", () => {
  it("gives each ref once, an annotated tag as its commit, and skips what is not a ref", () => {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    const c = "c".repeat(40);
    const out = [`${a}\tHEAD`, `${a}\trefs/heads/main`, `${b}\trefs/tags/v2`, `${c}\trefs/tags/v2^{}`, `${a}\trefs/tags/v1`, "warning: something", ""].join("\n");
    assert.deepEqual(parseRefs(out), [
      { name: "refs/heads/main", commit: a },
      { name: "refs/tags/v2", commit: c },
      { name: "refs/tags/v1", commit: a },
    ]);
  });
});

describe("git/remote-refs against repositories served over http", () => {
  const TOKEN = "lab-token-SENTINEL-4e1d";
  let root: string;
  let dataDir: string;
  let first: string;
  let second: string;
  let open: GitServer;
  let priv: GitServer;
  const repoOf = (s: GitServer) => `${s.url}/acme/widgets.git`;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-remote-refs-"));
    dataDir = join(root, "data");
    const repos = join(root, "repos");
    const seed = join(root, "seed");
    await mkdir(seed, { recursive: true });
    git(seed, "init", "--quiet", "-b", "main");
    await writeFile(join(seed, "README.md"), "# widgets\n");
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "one");
    first = git(seed, "rev-parse", "HEAD");
    git(seed, "branch", "stable");
    git(seed, "tag", "v1.0.0");
    await writeFile(join(seed, "README.md"), "# widgets, two\n");
    git(seed, "commit", "--quiet", "-am", "two");
    second = git(seed, "rev-parse", "HEAD");
    git(seed, "tag", "-a", "v1.1.0-rc.1", "-m", "a release candidate");
    const bare = join(repos, "acme", "widgets.git");
    git(root, "init", "--quiet", "--bare", "-b", "main", bare);
    git(seed, "push", "--quiet", bare, "main", "stable", "--tags");
    open = await serveGit(repos);
    priv = await serveGit(repos, { token: TOKEN });
  });
  after(async () => {
    await Promise.all([open.close(), priv.close()]);
    await rm(root, { recursive: true, force: true });
  });

  const services = (secrets: Record<string, string>, hosts: GitServer[] = []) =>
    standardServices({ secretsSource: secrets, dataDir, gitSecret: gitSecretOf([...STRUT_GIT_HOSTS, ...hosts.map((s) => ({ host: s.host, secret: "LAB_TOKEN" }))]) });
  const registry = { "git/remote-refs": remoteRefs } as StepRegistry;
  const run = async (config: Record<string, unknown>, bag = services({})) => {
    const events: RunEvent[] = [];
    const res = await runWorkflow(flow("t", { input: z.object({}), steps: [step("refs", "git/remote-refs", config)] }), {}, registry, { services: bag, onEvent: (e) => void events.push(e) });
    return { res, said: JSON.stringify([res, events]) };
  };

  it("lists every branch and tag of a public repository, an annotated tag as its commit, with no token and no clone", async () => {
    const { res } = await run({ repo: repoOf(open) });
    assert.equal(res.status, "success", res.error?.message);
    assert.deepEqual(res.output, {
      refs: [
        { name: "refs/heads/main", commit: second },
        { name: "refs/heads/stable", commit: first },
        { name: "refs/tags/v1.0.0", commit: first },
        { name: "refs/tags/v1.1.0-rc.1", commit: second },
      ],
    });
    assert.ok(open.seen.every((r) => r.password === undefined));
    assert.equal(existsSync(join(dataDir, "repos")), false, "no clone, no cache");
  });

  it("narrows to the patterns, matched against the end of a ref's name as git matches them", async () => {
    const tags = await run({ repo: repoOf(open), patterns: ["refs/tags/*"] });
    assert.deepEqual((tags.res.output as { refs: Array<{ name: string }> }).refs.map((r) => r.name), ["refs/tags/v1.0.0", "refs/tags/v1.1.0-rc.1"]);
    const stable = await run({ repo: repoOf(open), patterns: ["stable"] });
    assert.deepEqual(stable.res.output, { refs: [{ name: "refs/heads/stable", commit: first }] });
    const none = await run({ repo: repoOf(open), patterns: ["refs/heads/nothing"] });
    assert.deepEqual(none.res.output, { refs: [] });
  });

  it("refuses a pattern git would read as an option", async () => {
    const { res } = await run({ repo: repoOf(open), patterns: ["--upload-pack=touch /tmp/x"] });
    assert.equal(res.status, "error");
    assert.match(res.error!.message, /never starting with -/);
  });

  it("asks a private one with the run's token for its host, the token in no output, event or error", async () => {
    const { res, said } = await run({ repo: repoOf(priv), patterns: ["refs/tags/*"] }, services({ LAB_TOKEN: TOKEN }, [priv]));
    assert.equal(res.status, "success", res.error?.message);
    assert.equal((res.output as { refs: unknown[] }).refs.length, 2);
    assert.ok(priv.seen.some((r) => r.password === TOKEN), "git sent it, to its host");
    assert.ok(!said.includes(TOKEN));

    const none = await run({ repo: repoOf(priv) }, services({}, [priv]));
    assert.match(none.res.error!.message, /^remote_denied: .* asks for a credential — it is private, or there is no repository there — and this run has no token for its host$/);
    const missing = await run({ repo: `${open.url}/acme/nothing.git` });
    assert.match(missing.res.error!.message, /^remote_not_found: no repository at /);
  });
});
