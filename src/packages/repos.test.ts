/**
 * The ROUND TRIP (src/packages/repos.ts; plans/app-repos.md §3): a strut
 * working on a git repository that is a package — Open, edit through the
 * meta surface, Commit, Pull with git's merge and its conflicts, Create from
 * bare items into an empty remote — against local bare repositories
 * (`git init --bare`, as `file://` URLs), over the HTTP routes.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { KitLocation } from "../apps/kit.js";
import { kitForTests } from "../test-util/app-kit.js";
import { insteadOf } from "../test-util/git-remote.js";
import { createStrut, type Strut } from "../createStrut.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";
import type { InstalledPackage } from "./installed.js";
import type { CommitResult, PullResult, RepoView } from "./repos.js";
import moveToRepo from "../steps/lib/package/move-to-repo.js";
import commitStep from "../steps/lib/package/commit.js";
import { commitBranch } from "../steps/lib/package/_shared.js";
import { buildRegistryTools } from "../steps/core/agent.js";
import { proposalResultLines, type Proposal } from "../proposals.js";
import type { StepContext } from "../core.js";

const GIT_ID = ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"];
const TOKEN = "ghp_SENTINELtoken0123456789abcdefSENTINEL";
const HELLO = join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "__fixtures__", "hello");
const STEP = (type: string, body = "return { ok: true };") =>
  `import { z, defineStep } from "strut";\nexport default defineStep({ type: ${JSON.stringify(type)}, description: "x", input: z.object({}), output: z.any(), async run() { ${body} } });\n`;
/** A directory's files as \`POST /apps\` takes them. */
async function filesOf(dir: string): Promise<Record<string, { base64: string }>> {
  const out: Record<string, { base64: string }> = {};
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const at = join(d, e.name);
      if (e.isDirectory()) await walk(at);
      else out[relative(dir, at)] = { base64: (await readFile(at)).toString("base64") };
    }
  };
  await walk(dir);
  return out;
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
async function write(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
}
const SCORE = (name: string, message: string) => `name: ${name}\ndescription: Keep the score\nsteps:\n  - id: say\n    type: log\n    config: { message: ${JSON.stringify(message)} }\n`;
const json = (body: unknown, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

let root: string;
let n = 0;
/** An empty bare repository, as a `file://` URL. */
async function bareRemote(): Promise<{ dir: string; url: string }> {
  const dir = join(root, `remote-${++n}.git`);
  await mkdir(dir, { recursive: true });
  git(dir, "init", "--bare", "--quiet");
  return { dir, url: pathToFileURL(dir).href };
}
/** A bare repository holding the package acme/moon on `main`. */
async function moonRemote(): Promise<{ dir: string; url: string }> {
  const remote = await bareRemote();
  const work = join(root, `seed-${n}`);
  git(root, "clone", "--quiet", remote.url, work);
  await write(work, { "strut.yaml": "package: acme/moon\nversion: 0.1.0\n", "README.md": "# Moon\n", "workflows/score.yaml": SCORE("acme/moon/score", "one") });
  git(work, "add", ".");
  git(work, "commit", "--quiet", "-m", "first");
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/main");
  return remote;
}
/** A commit on the remote's main by someone else. */
async function pushElsewhere(remote: string, files: Record<string, string>, message: string): Promise<void> {
  const work = join(root, `other-${++n}`);
  git(root, "clone", "--quiet", "--branch", "main", remote, work);
  await write(work, files);
  git(work, "add", ".");
  git(work, "commit", "--quiet", "-m", message);
  git(work, "push", "--quiet", "origin", "HEAD:refs/heads/main");
}
const remoteFile = (dir: string, rev: string, path: string) => git(dir, "show", `${rev}:${path}`);
/** The bare remote refuses a push to `branch` as GitHub's branch protection does. */
async function protect(dir: string, branch: string): Promise<void> {
  const hook = join(dir, "hooks", "pre-receive");
  await writeFile(hook, `#!/bin/sh\nwhile read old new ref; do\n  if [ "$ref" = "refs/heads/${branch}" ]; then echo "GH006: Protected branch update failed for refs/heads/${branch}." >&2; exit 1; fi\ndone\nexit 0\n`);
  await chmod(hook, 0o755);
}

const boot = (dir: string, extra: Record<string, unknown> = {}): Promise<Strut> =>
  createStrut({
    ...extra,
    workspace: new WorkspaceManager(dir),
    store: new MemoryRunStore(),
    serveUi: false,
    scheduler: false,
    enableChat: false,
    systemWorkflows: false,
    browserWorkflows: false,
    privacyWorkflows: false, mediaWorkflows: false,
    job: false,
    orchestrator: false,
    builder: false,
    views: false,
    jamie: false,
    knowledge: false,
    concepts: false,
    stt: false,
    subscriptionPoll: false,
  });

const saved: Record<string, string | undefined> = {};
before(() => {
  for (const k of ["STRUT_API_KEY", "STRUT_PACKAGE_INDEXES", "STRUT_SECRET_KEY"]) saved[k] = process.env[k];
  delete process.env["STRUT_API_KEY"];
  process.env["STRUT_PACKAGE_INDEXES"] = "[]";
  process.env["STRUT_SECRET_KEY"] = "repos-test-secret";
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("a repo", () => {
  let strut: Strut;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-repos-"));
    strut = await boot(join(root, "ws"), { resolveActor: (c: { req: { header(n: string): string | undefined } }) => c.req.header("x-test-actor") });
  });
  afterEach(async () => {
    await strut.close?.();
    await rm(root, { recursive: true, force: true });
  });

  const req = (path: string, init?: RequestInit) => strut.app.request(path, init);
  const installed = async (): Promise<InstalledPackage | undefined> =>
    ((await (await req("/packages")).json()) as { packages: InstalledPackage[] }).packages.find((p) => p.package === "acme/moon");
  const editScore = async (from: string, to: string) => {
    const res = await req("/steps/meta%2Fedit-workflow/run", json({ config: { name: "acme/moon/score", edits: [{ old: from, new: to }] } }));
    const body = (await res.json()) as { status?: string; error?: unknown };
    assert.equal(body.status, "success", JSON.stringify(body.error));
  };

  it("opens, is edited through the meta surface, and commits straight to its branch: the remote holds the edit and the item is no fork", async () => {
    const remote = await moonRemote();
    const opened = await req("/packages/repos", json({ url: remote.url }));
    assert.equal(opened.status, 201, await opened.clone().text());
    const view = (await opened.json()) as RepoView;
    assert.equal(view.package, "acme/moon");
    assert.equal(view.version, "0.1.0");
    assert.equal(view.branch, "main");
    // A host's Commit… for a strut home names the repository's own route instead.
    for (const res of [await req("/packages/acme/moon/commit"), await req("/packages/acme/moon/commit", json({ message: "x" }))]) {
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { error: string }).error, /^package_commit_repository: acme\/moon is opened from .*: its Commit… is POST \/packages\/repos\/acme\/moon\/commit/);
    }
    const first = git(remote.dir, "rev-parse", "main");
    assert.equal(view.commit, first);
    assert.deepEqual(view.forked, []);
    // Installed through the repo door, at that commit.
    let pkg = await installed();
    assert.equal(pkg?.door, "repo");
    assert.equal(pkg?.items.find((i) => i.name === "acme/moon/score")?.modified, false);
    let meta = (await strut.workspace.getWorkflowMetadata("acme/moon/score"))!;
    assert.equal(meta.versions[meta.active]?.upstream?.commit, first);
    assert.equal(meta.versions[meta.active]?.upstream?.source.ref, `git+${remote.url}@main`);
    // The working copy is a checkout of the branch.
    assert.match(await readFile(join(view.workdir, "workflows", "score.yaml"), "utf8"), /"one"/);

    await editScore('"one"', '"two"');
    assert.equal((await installed())?.items.find((i) => i.name === "acme/moon/score")?.modified, true, "an edit is a fork");
    const repo = (await (await req("/packages/repos/acme/moon")).json()) as RepoView;
    assert.deepEqual(repo.forked, [{ kind: "workflow", name: "acme/moon/score" }]);
    const diff = (await (await req("/packages/repos/acme/moon/diff")).json()) as CommitResult["diff"];
    assert.deepEqual(diff.files, [{ path: "workflows/score.yaml", status: "modified" }]);
    assert.match(diff.patch, /\+.*"two"/);

    const committed = await req("/packages/repos/acme/moon/commit", json({ message: "Say two", branch: "main" }));
    assert.equal(committed.status, 201, await committed.clone().text());
    const done = (await committed.json()) as CommitResult;
    assert.equal(done.committed, true);
    assert.equal(done.pushed, true);
    assert.equal(done.branch, "main");
    assert.deepEqual(done.stamped, [{ kind: "workflow", name: "acme/moon/score" }]);
    // The remote's main moved to the commit, with the edit in it.
    assert.equal(git(remote.dir, "rev-parse", "main"), done.commit);
    assert.match(remoteFile(remote.dir, "main", "workflows/score.yaml"), /"two"/);
    assert.equal(git(remote.dir, "log", "-1", "--format=%s", "main"), "Say two");
    // No fork: the version was stamped with the commit, in place.
    pkg = await installed();
    assert.equal(pkg?.items.find((i) => i.name === "acme/moon/score")?.modified, false);
    meta = (await strut.workspace.getWorkflowMetadata("acme/moon/score"))!;
    assert.equal(Object.keys(meta.versions).length, 2, "the edit's version, stamped: no third version");
    assert.equal(meta.versions[meta.active]?.upstream?.commit, done.commit);
    assert.equal(meta.versions[meta.active]?.source, "repo");
    const after = (await (await req("/packages/repos/acme/moon")).json()) as RepoView;
    assert.equal(after.commit, done.commit);
    assert.equal(after.version, "0.1.0");
    assert.equal(after.onBranch, true, "a straight commit is on the branch it follows");
    assert.equal(after.pushedTo, undefined);
    // Nothing more to commit.
    const again = (await (await req("/packages/repos/acme/moon/commit", json({ message: "Nothing", branch: "main" }))).json()) as CommitResult;
    assert.equal(again.committed, false);
  });

  it("opens by its address alone a repository whose package is in a folder, and commits into that folder", async () => {
    const remote = await bareRemote();
    const work = join(root, `seed-${n}`);
    git(root, "clone", "--quiet", remote.url, work);
    await write(work, { "README.md": "# Tools\n", "packages/moon/strut.yaml": "package: acme/moon\nversion: 0.1.0\n", "packages/moon/workflows/score.yaml": SCORE("acme/moon/score", "one") });
    git(work, "add", ".");
    git(work, "commit", "--quiet", "-m", "first");
    git(work, "push", "--quiet", "origin", "HEAD:refs/heads/main");

    const opened = await req("/packages/repos", json({ url: remote.url }));
    assert.equal(opened.status, 201, await opened.clone().text());
    const view = (await opened.json()) as RepoView;
    assert.deepEqual([view.package, view.path, view.ref], ["acme/moon", "packages/moon", `git+${remote.url}@main#packages/moon`]);
    const meta = (await strut.workspace.getWorkflowMetadata("acme/moon/score"))!;
    assert.equal(meta.versions[meta.active]?.upstream?.source.ref, view.ref);

    await editScore('"one"', '"two"');
    const done = (await (await req("/packages/repos/acme/moon/commit", json({ message: "Say two", branch: "main" }))).json()) as CommitResult;
    assert.equal(done.pushed, true);
    assert.match(remoteFile(remote.dir, "main", "packages/moon/workflows/score.yaml"), /"two"/);
    assert.equal(git(remote.dir, "ls-tree", "--name-only", "main"), "README.md\npackages");
  });

  it("pulls: a conflict with the remote is named and installs nothing; resolved in the working copy, the next pull applies the merge", async () => {
    const remote = await moonRemote();
    const view = (await (await req("/packages/repos", json({ url: remote.url }))).json()) as RepoView;
    await editScore('"one"', '"mine"');
    await pushElsewhere(remote.url, { "workflows/score.yaml": SCORE("acme/moon/score", "theirs"), "workflows/extra.yaml": SCORE("acme/moon/extra", "x") }, "theirs");

    const conflicted = await req("/packages/repos/acme/moon/pull", json({}));
    assert.equal(conflicted.status, 409);
    const c = (await conflicted.json()) as PullResult & { error: string };
    assert.deepEqual(c.conflict, ["workflows/score.yaml"]);
    assert.match(c.error, /package_repo_conflict: git could not merge workflows\/score\.yaml/);
    assert.ok(c.local, "the workspace's edit was committed locally first");
    // Nothing installed: the fork is still active, the remote's new workflow is not here.
    const active = await strut.workspace.getWorkflowSource("acme/moon/score", (await strut.workspace.getWorkflowMetadata("acme/moon/score"))!.active);
    assert.match(active, /"mine"/);
    assert.equal(await strut.workspace.getWorkflowMetadata("acme/moon/extra"), null);
    // The working copy holds git's markers; a Commit waits for the pull.
    assert.match(await readFile(join(view.workdir, "workflows", "score.yaml"), "utf8"), /<<<<<<<[\s\S]*"mine"[\s\S]*=======[\s\S]*"theirs"/);
    assert.deepEqual(((await (await req("/packages/repos/acme/moon")).json()) as RepoView).conflict, ["workflows/score.yaml"]);
    assert.equal((await req("/packages/repos/acme/moon/commit", json({ message: "x", branch: "main" }))).status, 409);
    // Pulled again before it is resolved: still the conflict.
    assert.equal((await req("/packages/repos/acme/moon/pull", json({}))).status, 409);

    // A person resolves it in the working copy.
    await writeFile(join(view.workdir, "workflows", "score.yaml"), SCORE("acme/moon/score", "both"));
    git(view.workdir, "add", "workflows/score.yaml");
    const pulled = await req("/packages/repos/acme/moon/pull", json({}));
    assert.equal(pulled.status, 200, await pulled.clone().text());
    const p = (await pulled.json()) as PullResult;
    assert.equal(p.conflict, undefined);
    const meta = (await strut.workspace.getWorkflowMetadata("acme/moon/score"))!;
    assert.match(await strut.workspace.getWorkflowSource("acme/moon/score", meta.active), /"both"/);
    assert.equal(meta.versions[meta.active]?.upstream?.commit, p.commit);
    assert.ok(await strut.workspace.getWorkflowMetadata("acme/moon/extra"), "the remote's new workflow is installed");
    const pkg = await installed();
    assert.ok(pkg?.items.every((i) => i.modified === false), "nothing is a fork after the merge is applied");
    // The merge is the working copy's, not yet the remote's: a Commit pushes it.
    assert.match(remoteFile(remote.dir, "main", "workflows/score.yaml"), /"theirs"/);
    const done = (await (await req("/packages/repos/acme/moon/commit", json({ message: "Merge", branch: "main" }))).json()) as CommitResult;
    assert.equal(done.pushed, true);
    assert.match(remoteFile(remote.dir, "main", "workflows/score.yaml"), /"both"/);
  });

  it("pulls a remote change into the workspace with no conflict, and retires what the remote deleted", async () => {
    const remote = await moonRemote();
    await req("/packages/repos", json({ url: remote.url }));
    await pushElsewhere(remote.url, { "strut.yaml": "package: acme/moon\nversion: 0.2.0\n", "workflows/score.yaml": SCORE("acme/moon/score", "three"), "workflows/more.yaml": SCORE("acme/moon/more", "m") }, "three");
    let p = (await (await req("/packages/repos/acme/moon/pull", json({}))).json()) as PullResult;
    assert.equal(p.local, undefined, "nothing was edited here, so nothing was committed first");
    const listed = ((await (await req("/packages/repos")).json()) as { repos: RepoView[] }).repos;
    assert.equal(listed.find((r) => r.package === "acme/moon")?.version, "0.2.0", "GET /packages/repos reflects the pulled version");
    assert.equal(((await (await req("/packages/repos/acme/moon")).json()) as RepoView).version, "0.2.0");
    const meta = (await strut.workspace.getWorkflowMetadata("acme/moon/score"))!;
    assert.match(await strut.workspace.getWorkflowSource("acme/moon/score", meta.active), /"three"/);
    assert.ok(await strut.workspace.getWorkflowMetadata("acme/moon/more"));
    // The remote deletes a workflow: the next pull retires it here.
    const work = join(root, "deleter");
    git(root, "clone", "--quiet", "--branch", "main", remote.url, work);
    git(work, "rm", "--quiet", "workflows/more.yaml");
    git(work, "commit", "--quiet", "-m", "less");
    git(work, "push", "--quiet", "origin", "HEAD:refs/heads/main");
    p = (await (await req("/packages/repos/acme/moon/pull", json({}))).json()) as PullResult;
    assert.equal(await strut.workspace.getWorkflowMetadata("acme/moon/more"), null);
    assert.ok(p.install?.packages[0]?.items.some((i) => i.name === "acme/moon/more" && i.status === "retired"));
  });

  it("a revert pulled in makes the older version the package's again, and the package reads so once it is edited here", async () => {
    const remote = await moonRemote();
    await req("/packages/repos", json({ url: remote.url }));
    await pushElsewhere(remote.url, { "workflows/score.yaml": SCORE("acme/moon/score", "two") }, "two");
    await req("/packages/repos/acme/moon/pull", json({}));
    await pushElsewhere(remote.url, { "workflows/score.yaml": SCORE("acme/moon/score", "one") }, "revert");
    await req("/packages/repos/acme/moon/pull", json({}));
    const head = git(remote.dir, "rev-parse", "main");
    const meta = (await strut.workspace.getWorkflowMetadata("acme/moon/score"))!;
    assert.deepEqual([meta.active, Object.keys(meta.versions), meta.versions["v1"]?.upstream?.commit], ["v1", ["v1", "v2"], head], "the first version, stamped with the revert");

    await editScore('"one"', '"mine"');
    const p = (await installed())!;
    assert.equal(p.commit, head, "at the revert, not the commit before it");
    assert.deepEqual(p.items.find((i) => i.name === "acme/moon/score"), { kind: "workflow", name: "acme/moon/score", installed: "v1", active: "v3", modified: true });
  });

  it("commits to a new branch, and a workflow deleted here is deleted in the commit", async () => {
    const remote = await moonRemote();
    await pushElsewhere(remote.url, { "workflows/gone.yaml": SCORE("acme/moon/gone", "g") }, "gone");
    await req("/packages/repos", json({ url: remote.url }));
    assert.equal((await req("/workflows/acme%2Fmoon%2Fgone", { method: "DELETE" })).status, 200);
    const repo = (await (await req("/packages/repos/acme/moon")).json()) as RepoView;
    assert.deepEqual(repo.deleted, [{ kind: "workflow", name: "acme/moon/gone" }]);
    const done = (await (await req("/packages/repos/acme/moon/commit", json({ message: "Drop gone", branch: "drop-gone" }))).json()) as CommitResult;
    assert.equal(done.branch, "drop-gone");
    assert.match(done.prSkipped ?? "", /not on GitHub/);
    assert.equal(git(remote.dir, "ls-tree", "--name-only", "drop-gone", "workflows/").includes("gone.yaml"), false);
    assert.match(git(remote.dir, "ls-tree", "--name-only", "main", "workflows/"), /gone\.yaml/, "main is untouched");
    // The box runs a commit main does not hold yet, and says on which branch it is.
    let view = (await (await req("/packages/repos/acme/moon")).json()) as RepoView;
    assert.equal(view.commit, done.commit);
    assert.equal(view.onBranch, false);
    assert.equal(view.pushedTo, "drop-gone");
    // Merged on the remote: told once this strut fetches it (a Pull).
    git(remote.dir, "update-ref", "refs/heads/main", done.commit);
    assert.equal(((await (await req("/packages/repos/acme/moon")).json()) as RepoView).onBranch, false, "no fetch on a read");
    assert.equal((await req("/packages/repos/acme/moon/pull", json({}))).status, 200);
    view = (await (await req("/packages/repos/acme/moon")).json()) as RepoView;
    assert.equal(view.onBranch, true);
    assert.equal(view.pushedTo, undefined);
  });

  it("creates a repo from bare items in an EMPTY remote, opens it, and retires the originals only when asked", async () => {
    await strut.workspace.publishWorkflowByContent("hello", SCORE("hello", "hi"));
    const remote = await bareRemote();
    const created = await req("/packages/repos/create", json({ url: remote.url, package: "acme/made", version: "0.1.0", workflows: ["hello"] }));
    assert.equal(created.status, 201, await created.clone().text());
    const view = (await created.json()) as RepoView & { originals: unknown };
    assert.deepEqual(view.originals, [{ kind: "workflow", name: "hello" }]);
    assert.equal(view.branch, "main");
    // The remote's first commit is the package.
    assert.match(remoteFile(remote.dir, "main", "strut.yaml"), /package: acme\/made/);
    assert.match(remoteFile(remote.dir, "main", "workflows/hello.yaml"), /"hi"/);
    assert.equal(view.commit, git(remote.dir, "rev-parse", "main"));
    // Installed under the package; the original stays until retired.
    assert.ok(await strut.workspace.getWorkflowMetadata("acme/made/hello"));
    assert.ok(await strut.workspace.getWorkflowMetadata("hello"));
    // A non-empty remote is refused.
    const again = await req("/packages/repos/create", json({ url: remote.url, package: "acme/other", version: "0.1.0", workflows: ["hello"] }));
    assert.equal(again.status, 409);
    assert.match(((await again.json()) as { error: string }).error, /package_repo_not_empty/);
    // Retire on the person's word.
    const retired = (await (await req("/packages/repos/acme/made/retire", json({ items: [{ kind: "workflow", name: "hello" }, { kind: "workflow", name: "acme/made/hello" }] }))).json()) as {
      retired: unknown[];
      failed: Array<{ name: string }>;
    };
    assert.deepEqual(retired.retired, [{ kind: "workflow", name: "hello" }]);
    assert.deepEqual(retired.failed.map((f) => f.name), ["acme/made/hello"], "only an original Create named");
    assert.equal(await strut.workspace.getWorkflowMetadata("hello"), null);
    // Closed: the record and the working copy go, the items stay.
    assert.equal((await req("/packages/repos/acme/made", { method: "DELETE" })).status, 200);
    assert.equal((await req("/packages/repos/acme/made")).status, 404);
    assert.ok(await strut.workspace.getWorkflowMetadata("acme/made/hello"));
  });

  it("lists the GitHub forks of a repository that the person's token can push to", async () => {
    await strut.close?.();
    const asked: string[] = [];
    const answer = (status: number, body: unknown) => ({ status, ok: status < 400, headers: {}, body });
    const http = async (at: string, init?: { headers?: Record<string, string> }) => {
      asked.push(`${at.replace("https://api.github.com", "")} ${init?.headers?.["authorization"] ?? "no token"}`);
      if (at.includes("/repos/acme/moon/forks")) {
        return answer(200, [
          { full_name: "me/moon", permissions: { push: true } },
          { full_name: "stranger/moon", permissions: { push: false } },
          // The list says nothing of these two: each is asked about itself.
          { full_name: "team/moon" },
          { full_name: "gone/moon" },
          { full_name: "not a name", permissions: { push: true } },
        ]);
      }
      if (at.endsWith("/repos/team/moon")) return answer(200, { permissions: { push: true } });
      if (at.endsWith("/repos/gone/moon")) return answer(404, { message: "Not Found" });
      return answer(500, {});
    };
    strut = await boot(join(root, "ws"), { services: { http } });
    const forks = async (url: string) => (await req(`/packages/repos/forks?url=${encodeURIComponent(url)}`)).json();

    // With no token nothing is asked of GitHub: there is no one to ask as.
    assert.deepEqual(await forks("https://github.com/acme/moon"), { forks: [] });
    assert.deepEqual(asked, []);

    assert.equal((await req("/secrets/GITHUB_TOKEN", json({ value: TOKEN }, "PUT"))).status, 200);
    // By the ref a package is installed from: the folder goes with each fork, as Open takes it.
    assert.deepEqual(await forks("git+https://github.com/acme/moon@main#packages/moon"), {
      forks: [
        { name: "me/moon", url: "https://github.com/me/moon", path: "packages/moon" },
        { name: "team/moon", url: "https://github.com/team/moon", path: "packages/moon" },
      ],
    });
    assert.deepEqual(asked, [
      `/repos/acme/moon/forks?per_page=100&sort=newest Bearer ${TOKEN}`,
      `/repos/team/moon Bearer ${TOKEN}`,
      `/repos/gone/moon Bearer ${TOKEN}`,
    ]);
    assert.deepEqual(await forks("https://github.com/acme/moon/"), {
      forks: [
        { name: "me/moon", url: "https://github.com/me/moon" },
        { name: "team/moon", url: "https://github.com/team/moon" },
      ],
    });

    // Another host has no forks to list; GitHub not answering is no forks, never a refusal.
    asked.length = 0;
    assert.deepEqual(await forks("https://gitlab.com/acme/moon"), { forks: [] });
    assert.deepEqual(asked, []);
    assert.deepEqual(await forks("https://github.com/acme/other"), { forks: [] });
    assert.equal((await req("/packages/repos/forks")).status, 400);
    assert.equal((await req(`/packages/repos/forks?url=${encodeURIComponent("not a repository")}`)).status, 400);
  });

  it("never writes, logs or answers with the token", async () => {
    // The repository is on "github.com", whose token is GITHUB_TOKEN: its
    // git reads the local remote, and GitHub's GET /user answers for it.
    const remote = await moonRemote();
    const url = "https://github.com/acme/moon";
    await strut.close?.();
    const http = async () => ({ status: 200, ok: true, headers: {}, body: { login: "octocat", id: 1 } });
    strut = await boot(join(root, "ws"), { services: { shell: insteadOf({ [url]: remote.url }), http } });
    assert.equal((await req("/secrets/GITHUB_TOKEN", json({ value: TOKEN }, "PUT"))).status, 200);
    const said: string[] = [];
    const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    for (const k of ["log", "warn", "error", "info"] as const) console[k] = (...args: unknown[]) => void said.push(args.map(String).join(" "));
    try {
      const opened = await req("/packages/repos", json({ url }));
      assert.equal(opened.status, 201);
      const bodies = [await opened.text()];
      // A remote whose hook prints the environment it was pushed with — the
      // token is in it, on a local push — and refuses.
      await writeFile(join(remote.dir, "hooks", "pre-receive"), '#!/bin/sh\necho "env token=$STRUT_GIT_TOKEN" >&2\nexit 1\n');
      await chmod(join(remote.dir, "hooks", "pre-receive"), 0o755);
      await editScore('"one"', '"two"');
      const refused = await req("/packages/repos/acme/moon/commit", json({ message: "Say two", branch: "main" }));
      assert.equal(refused.status, 409);
      const error = ((await refused.json()) as { error: string }).error;
      assert.match(error, /push_rejected: .*env token=\*\*\*/, "the hook ran with the token, which the answer masks");
      bodies.push(error);
      bodies.push(await (await req("/packages/repos")).text());
      bodies.push(await (await req("/packages/repos/acme/moon/pull", json({}))).text());
      bodies.push(await (await req("/packages/repos", json({ url: pathToFileURL(join(root, "nowhere.git")).href }))).text());
      const onFile = await readFile(join(root, "ws", "packages", "repos.json"), "utf8");
      assert.match(onFile, /"package": "acme\/moon"/);
      for (const text of [onFile, ...bodies, ...said]) assert.equal(text.includes(TOKEN), false, `the token leaked: ${text.slice(0, 300)}`);
    } finally {
      Object.assign(console, orig);
    }
  });

  it("a GitHub fork's pull request goes to the repository it was forked from; one GitHub refuses there is a pull request not opened, never a failed commit", async () => {
    // The fork is on "github.com" (its git reads the local remote). GitHub's
    // API is a fake: `http` answers what strut reads itself (whose token it
    // is, what the repository is a fork of), `fetch` what Octokit sends.
    const remote = await moonRemote();
    const url = "https://github.com/me/moon";
    await strut.close?.();
    const http = async (at: string) =>
      at.endsWith("/repos/me/moon")
        ? { status: 200, ok: true, headers: {}, body: { fork: true, parent: { full_name: "acme/moon" } } }
        : { status: 200, ok: true, headers: {}, body: { login: "me", id: 1 } };
    strut = await boot(join(root, "ws"), { services: { shell: insteadOf({ [url]: remote.url }), http } });
    assert.equal((await req("/secrets/GITHUB_TOKEN", json({ value: TOKEN }, "PUT"))).status, 200);
    const sent: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    let refuse = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (u.hostname !== "api.github.com") return realFetch(input as never, init);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      sent.push({ method, path: decodeURIComponent(`${u.pathname}${u.search}`), ...(body ? { body } : {}) });
      const answer = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
      if (method === "GET") return answer(200, []);
      if (refuse) return answer(403, { message: "Resource not accessible by personal access token" });
      return answer(201, { html_url: "https://github.com/acme/moon/pull/4", number: 4, head: { ref: "say-two", sha: "abc" }, base: { ref: "main" } });
    }) as typeof fetch;
    try {
      const view = (await (await req("/packages/repos", json({ url }))).json()) as RepoView;
      assert.equal(view.forkOf, "acme/moon", "read off GitHub when the repo was opened");

      await editScore('"one"', '"two"');
      const done = (await (await req("/packages/repos/acme/moon/commit", json({ message: "Say two\n\nThe score says two.", branch: "say-two" }))).json()) as CommitResult;
      assert.deepEqual(done.pr, { url: "https://github.com/acme/moon/pull/4", number: 4, created: true });
      assert.match(remoteFile(remote.dir, "say-two", "workflows/score.yaml"), /"two"/, "the branch is pushed to the fork");
      assert.deepEqual(sent, [
        { method: "GET", path: "/repos/acme/moon/pulls?head=me:say-two&state=open&per_page=1" },
        { method: "POST", path: "/repos/acme/moon/pulls", body: { head: "me:say-two", base: "main", title: "Say two", body: "The score says two." } },
      ]);

      // The token pushes to the fork and may open nothing on its parent.
      refuse = true;
      await editScore('"two"', '"three"');
      const again = await req("/packages/repos/acme/moon/commit", json({ message: "Say three", branch: "say-three" }));
      assert.equal(again.status, 201, await again.clone().text());
      const skipped = (await again.json()) as CommitResult;
      assert.deepEqual([skipped.committed, skipped.pushed, skipped.pr], [true, true, undefined]);
      assert.match(skipped.prSkipped ?? "", /^GitHub refused to create the pull request \(HTTP 403: .*\) — open it on acme\/moon from the branch say-three$/);
      assert.match(remoteFile(remote.dir, "say-three", "workflows/score.yaml"), /"three"/);
      assert.deepEqual(((await (await req("/packages/repos/acme/moon")).json()) as RepoView).forked, [], "committed: nothing is a fork here");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("keeps the commit message an agent saved for the edits until a commit, or a pull's commit of them, takes it", async () => {
    const remote = await moonRemote();
    const view = (await (await req("/packages/repos", json({ url: remote.url }))).json()) as RepoView;
    const step = async (config: Record<string, unknown>) => {
      const body = (await (await req("/steps/package%2Fcommit-message/run", json({ config }))).json()) as { status: string; output?: unknown; error?: { message?: string } };
      assert.equal(body.status, "success", JSON.stringify(body.error));
      return body.output as { package: string; message: string | null; changed: string[] };
    };
    const saved = async () => ((await (await req("/packages/repos/acme/moon")).json()) as RepoView).message;

    await editScore('"one"', '"two"');
    assert.deepEqual(await step({ package: "acme/moon" }), { package: "acme/moon", message: null, changed: ["acme/moon/score"] }, "read: nothing saved yet, and what changed");
    await step({ package: "acme/moon", message: "  Say two\n\nThe score says two now.\n" });
    assert.equal(await saved(), "Say two\n\nThe score says two now.", "on the repo, for the Commit panel");
    assert.equal((await step({ package: "acme/moon" })).message, "Say two\n\nThe score says two now.");
    await step({ package: "acme/moon", message: " " });
    assert.equal(await saved(), undefined, "blank clears it");
    // A Commit takes the edits, and the message with them.
    await step({ package: "acme/moon", message: "Say two" });
    await req("/packages/repos/acme/moon/commit", json({ message: "Say two", branch: "main" }));
    assert.equal(await saved(), undefined);

    // A pull commits the edits first, under the saved message.
    await editScore('"two"', '"three"');
    await step({ package: "acme/moon", message: "Say three" });
    await pushElsewhere(remote.url, { "workflows/more.yaml": SCORE("acme/moon/more", "m") }, "more");
    const p = (await (await req("/packages/repos/acme/moon/pull", json({}))).json()) as PullResult;
    assert.ok(p.local);
    assert.equal(git(view.workdir, "log", "-1", "--format=%s", p.local), "Say three");
    assert.equal(await saved(), undefined);

    const refused = (await (await req("/steps/package%2Fcommit-message/run", json({ config: { package: "acme/sun", message: "x" } }))).json()) as { status: string; error?: { message?: string } };
    assert.equal(refused.status, "error");
    assert.match(refused.error?.message ?? "", /acme\/sun is neither installed nor opened here as a repo/);
  });

  it("an agent's commit goes straight to the followed branch once a person accepts it; a protected branch falls back to a new branch, and the applied card says it is not merged", async () => {
    const remote = await moonRemote();
    const view = (await (await req("/packages/repos", json({ url: remote.url }))).json()) as RepoView;
    const ctx: StepContext = { runId: "r1", path: "orchestrator/turn", scope: {}, input: undefined, emit: async () => {}, services: strut.services, registry: strut.getRegistry(), actor: "ann", principal: "ann" };
    type Tool = { execute: (input: unknown, o?: { strutToolPath?: string }) => Promise<unknown> };
    let calls = 0;
    const propose = async (input: Record<string, unknown>) => {
      const tool = buildRegistryTools(["package/commit"], strut.getRegistry(), ctx, (d: unknown) => d, { approve: new Set(["package/commit"]), session: "s1" })["package_commit"] as Tool;
      const out = (await tool.execute(input, { strutToolPath: `orchestrator/turn/00${++calls}-package_commit` })) as Record<string, unknown>;
      assert.equal(out["status"], "pending", JSON.stringify(out));
      return (await (strut.services as { proposals: { get(id: string): Promise<Proposal | null> } }).proposals.get(out["proposal"] as string))!;
    };
    const accept = async (id: string) => {
      const res = await req(`/proposals/${id}/decide`, { ...json({ action: "accept" }), headers: { "content-type": "application/json", "x-test-actor": "bea" } });
      const body = (await res.json()) as Proposal;
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.status, "applied", JSON.stringify(body.result));
      return { p: body, out: body.result!.output as CommitResult };
    };

    // No branch named: straight to main, as the card says.
    await editScore('"one"', '"two"');
    // An agent commits in the working copy itself, under a name of its own:
    // the yes still makes the person's one commit, under the message they read.
    await writeFile(join(view.workdir, "NOTES.md"), "agent notes\n");
    git(view.workdir, "add", "-A");
    git(view.workdir, "-c", "user.name=strut", "-c", "user.email=strut@strut.invalid", "commit", "-q", "-m", "agent's own");
    const first = await propose({ package: "acme/moon", message: "Say two" });
    assert.match(first.card?.title ?? "", /^Commit \d+ changes? to .* → main$/);
    assert.equal(first.card?.summary, "Say two");
    assert.equal(first.card?.fields.find((f) => f.label === "Branch")?.value, "main, pushed as whoever accepts (a new branch with a pull request instead, if main is protected)");
    assert.ok(first.card?.fields.every((f) => !f.danger), "a push to the branch it follows is no error");
    const one = await accept(first.id);
    assert.deepEqual([one.out.branch, one.out.pushed, one.out.pr, one.out.protectedBranch], ["main", true, undefined, undefined]);
    assert.match(remoteFile(remote.dir, "main", "workflows/score.yaml"), /"two"/);
    assert.equal(one.p.decision?.by, "bea");
    assert.equal(git(remote.dir, "log", "-1", "--format=%an %s", "main"), "bea Say two", "the person who accepted is its author, under the message they read");
    assert.equal(git(remote.dir, "log", "--format=%an", "main").split("\n").filter((n) => n === "strut").length, 0, "the agent's own commit is folded in");
    assert.equal(git(remote.dir, "show", "main:NOTES.md"), "agent notes");
    assert.equal(one.p.result?.outcome, `Pushed to main (${one.out.commit.slice(0, 7)}).`);
    assert.match(proposalResultLines([one.p])[0]!, /applied · package\/commit "Commit .* → main" · Pushed to main \(/, "the session is told where it went");

    // main protected: the same yes lands on a new branch, and says it is not merged.
    await protect(remote.dir, "main");
    await editScore('"two"', '"three"');
    const two = await accept((await propose({ package: "acme/moon", message: "Say three" })).id);
    assert.equal(two.out.protectedBranch, "main");
    assert.match(two.out.branch ?? "", /^strut\/moon-[0-9a-f]{8}$/);
    assert.match(two.out.prSkipped ?? "", /is not on GitHub/, "a file:// remote has no pull request to open");
    assert.match(remoteFile(remote.dir, "main", "workflows/score.yaml"), /"two"/, "main is untouched");
    assert.match(remoteFile(remote.dir, two.out.branch!, "workflows/score.yaml"), /"three"/);
    assert.match(two.p.result?.outcome ?? "", /^main is protected\. Pushed to the branch strut\/moon-[0-9a-f]{8}, not merged yet\. No pull request: .*is not on GitHub/);

    // On GitHub the line is the pull request to merge.
    assert.equal(
      commitStep.outcome!({ committed: true, commit: "2b98dd7cfebd", branch: "strut/teleop-ecf506be", pushed: true, pr: { url: "https://github.com/acme/moon/pull/1", number: 1, created: true } }),
      "Not merged yet: [pull request #1](https://github.com/acme/moon/pull/1).",
    );
  });

  it("an agent's commit names its target: straight by default, a new branch when it asks for a pull request or the repo is a fork", () => {
    assert.equal(commitBranch({}, { branch: "main" }), "main");
    assert.equal(commitBranch({ pr: false }, { branch: "main" }), "main");
    assert.equal(commitBranch({ pr: true }, { branch: "main" }), undefined);
    assert.equal(commitBranch({}, { branch: "main", forkOf: "acme/moon" }), undefined, "a fork's goes to its parent as a pull request");
    assert.equal(commitBranch({ branch: "say-four" }, { branch: "main" }), "say-four");
  });

  it("a commit, a move and a new repo say which job asked: a new repo's copies are that job's, and the versions the other two only stamp stay whose they were", async () => {
    const ctx: StepContext = { runId: "r1", path: "job/work", scope: {}, input: undefined, emit: async () => {}, services: strut.services, registry: strut.getRegistry(), job: "j1", actor: "ann", principal: "ann" };
    type Tool = { execute: (input: unknown, o?: { strutToolPath?: string }) => Promise<unknown> };
    /** The job's run asks, and bea accepts. */
    const accepted = async (step: string, input: Record<string, unknown>) => {
      const name = step.replace(/[/-]/g, "_");
      const out = (await (buildRegistryTools([step], strut.getRegistry(), ctx, (d: unknown) => d, { approve: new Set([step]), session: "s1" })[name] as Tool).execute(input, { strutToolPath: `job/work/001-${name}` })) as Record<string, unknown>;
      const res = await req(`/proposals/${out["proposal"]}/decide`, { ...json({ action: "accept" }), headers: { "content-type": "application/json", "x-test-actor": "bea" } });
      const body = (await res.json()) as Proposal;
      assert.equal(body.status, "applied", JSON.stringify(body.result ?? body));
    };
    const madeBy = async (name: string) => {
      const meta = (await strut.workspace.getWorkflowMetadata(name))!;
      const { source, actor, job, runId } = meta.versions[meta.active]!;
      return [source, actor, job, runId];
    };
    // Commit: what was edited here is on the branch now, and still its editor's.
    const moon = await moonRemote();
    assert.equal((await req("/packages/repos", json({ url: moon.url }))).status, 201);
    await strut.workspace.publishWorkflowByContent("acme/moon/score", SCORE("acme/moon/score", "two"), undefined, undefined, undefined, { source: "agent", actor: "cy", job: "j0", runId: "r0" });
    await accepted("package/commit", { package: "acme/moon", message: "Two" });
    assert.match(remoteFile(moon.dir, "main", "workflows/score.yaml"), /"two"/);
    assert.deepEqual(await madeBy("acme/moon/score"), ["repo", "cy", "j0", "r0"]);

    // Move: the package as it is installed, in place.
    assert.equal((await req("/packages/repos/acme/moon", { method: "DELETE" })).status, 200);
    assert.ok((await req("/packages/acme/moon", { method: "DELETE" })).ok);
    assert.equal((await req("/packages/install", json({ ref: `git+${moon.url}@main` }))).status, 201);
    const again = await madeBy("acme/moon/score");
    assert.deepEqual(again.slice(1), [undefined, undefined, undefined], "installed again, by nobody named");
    await accepted("package/move-to-repo", { package: "acme/moon", url: moon.url });
    assert.deepEqual(await madeBy("acme/moon/score"), ["repo", ...again.slice(1)]);

    // What each hands the package's door.
    const asked: Record<string, unknown>[] = [];
    const door = async (_pkg: string, o: Record<string, unknown>) => void asked.push(o);
    const bound = { ...ctx, services: { packages: { commit: door, moveToRepo: door } }, runId: "proposal:p1", proposal: { id: "p1", by: { workflow: "job", runId: "r1" } } } as never;
    await commitStep.run({ package: "acme/moon", message: "Two" }, bound);
    await moveToRepo.run({ package: "acme/moon", url: moon.url }, bound);
    const by = { proposal: "p1", actor: "ann", job: "j1", runId: "r1" };
    assert.deepEqual(asked, [{ ...by, message: "Two" }, { ...by, url: moon.url }]);

    // Create: a bare item copied under the package's name.
    await strut.workspace.publishWorkflowByContent("hello", SCORE("hello", "hi"));
    await accepted("package/create-repo", { package: "acme/made", version: "0.1.0", url: (await bareRemote()).url, workflows: ["hello"] });
    assert.deepEqual(await madeBy("acme/made/hello"), ["repo", "bea", "j1", "r1"]);
    assert.equal((await madeBy("hello"))[2], undefined);
  });

  it("refuses package/commit outside an accepted proposal", async () => {
    const remote = await moonRemote();
    await req("/packages/repos", json({ url: remote.url }));
    const direct = (await (await req("/steps/package%2Fcommit/run", json({ config: { package: "acme/moon", message: "Push it" } }))).json()) as { status: string; error?: { message?: string } };
    assert.equal(direct.status, "error");
    assert.match(direct.error?.message ?? "", /runs only as a proposal a person accepted/);
    const door = (strut.services as { packages: { commit(p: string, o: { proposal: string; message: string }): Promise<unknown> } }).packages.commit;
    await assert.rejects(door("acme/moon", { proposal: "nope", message: "Push it" }), /package_commit_needs_person/);
    assert.equal(git(remote.dir, "log", "--format=%s", "main"), "first", "nothing was pushed");
  });
});

describe("adding to a repo", () => {
  let kit: KitLocation;
  let strut: Strut;
  before(async () => {
    kit = await kitForTests();
  });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-repos-add-"));
    strut = await boot(join(root, "ws"), { kit });
  });
  afterEach(async () => {
    await strut.close?.();
    await rm(root, { recursive: true, force: true });
  });
  const req = (path: string, init?: RequestInit) => strut.app.request(path, init);
  const publish = (name: string, message: string) => req("/workflows", json({ name, yaml: SCORE(name, message) }));

  it("takes a new workflow, step, helper and app under an OPEN repo's prefix, and a Commit writes them to the remote as the package's", async () => {
    const remote = await moonRemote();
    assert.equal((await req("/packages/repos", json({ url: remote.url }))).status, 201);
    // A new name under the package: the open repo takes it, from any door.
    const wf = await publish("acme/moon/ghost", "boo");
    assert.equal(wf.status, 201, await wf.clone().text());
    assert.equal((await req("/steps", json({ name: "acme/moon/_util", code: "export const twice = (n: number) => n * 2;\n" }))).status, 201);
    const step = await req("/steps", json({ name: "acme/moon/replay", code: STEP("acme/moon/replay") }));
    assert.equal(step.status, 201, await step.clone().text());
    const app = await req("/apps", json({ name: "acme/moon/game", files: await filesOf(HELLO) }));
    assert.equal(app.status, 201, await app.clone().text());
    const view = (await (await req("/packages/repos/acme/moon")).json()) as RepoView;
    assert.deepEqual(
      view.added.map((i) => `${i.kind}:${i.name}`).sort(),
      ["app:acme/moon/game", "step:acme/moon/_util", "step:acme/moon/replay", "workflow:acme/moon/ghost"],
    );
    assert.deepEqual(view.forked, []);

    const done = (await (await req("/packages/repos/acme/moon/commit", json({ message: "Add the ghost", branch: "main" }))).json()) as CommitResult;
    assert.equal(done.pushed, true, JSON.stringify(done));
    const files = git(remote.dir, "ls-tree", "-r", "--name-only", "main").split("\n");
    for (const f of ["workflows/ghost.yaml", "steps/replay.ts", "steps/_util.ts", "apps/game/app.yaml", "apps/game/src/App.tsx"]) assert.ok(files.includes(f), `${f} is in the commit: ${files.join(", ")}`);
    assert.equal(files.some((f) => f.startsWith("apps/game/dist/")), false, "no build output");
    assert.match(remoteFile(remote.dir, "main", "workflows/ghost.yaml"), /"boo"/);
    // The package's now: stamped with the commit, nothing new or edited.
    const meta = (await strut.workspace.getWorkflowMetadata("acme/moon/ghost"))!;
    assert.equal(meta.versions[meta.active]?.upstream?.commit, done.commit);
    const pkg = ((await (await req("/packages")).json()) as { packages: InstalledPackage[] }).packages.find((p) => p.package === "acme/moon");
    assert.deepEqual(
      pkg?.items.map((i) => `${i.kind}:${i.name}:${i.modified}`).sort(),
      ["app:acme/moon/game:false", "step:acme/moon/_util:false", "step:acme/moon/replay:false", "workflow:acme/moon/ghost:false", "workflow:acme/moon/score:false"],
    );
    const after = (await (await req("/packages/repos/acme/moon")).json()) as RepoView;
    assert.deepEqual([after.added, after.forked], [[], []]);
  });

  it("pulls a change to an app that has the name of one of the package's workflows, each as its own item", async () => {
    // One name, two kinds, as stadeum/canvas ships `canvas` the workflow and `canvas` the app. What the install does
    // with each is its own: an app that changed is published though the workflow of its name did not, and the
    // other way round.
    const APP = (text: string) => ({
      "apps/score/app.yaml": "title: Score\ndescription: The score, shown.\nicon: hand\ngrants:\n  workflows: []\n  steps: []\n",
      "apps/score/src/App.tsx": `export default function App() {\n  return <main>${text}</main>;\n}\n`,
    });
    const remote = await moonRemote();
    await pushElsewhere(remote.url, APP("one"), "an app named as the workflow");
    const opened = await req("/packages/repos", json({ url: remote.url }));
    assert.equal(opened.status, 201, await opened.clone().text());
    const appAt = async () => {
      const a = (await strut.workspace.getApp("acme/moon/score"))!;
      return { label: a.active, count: Object.keys(a.versions).length, ...a.versions[a.active]! };
    };
    const flowAt = async () => {
      const m = (await strut.workspace.getWorkflowMetadata("acme/moon/score"))!;
      return { label: m.active, count: Object.keys(m.versions).length, ...m.versions[m.active]! };
    };
    const app1 = await appAt();
    const flow1 = await flowAt();

    // The remote changes the app alone.
    await pushElsewhere(remote.url, APP("two"), "the app alone");
    let p = (await (await req("/packages/repos/acme/moon/pull", json({}))).json()) as PullResult;
    const app2 = await appAt();
    assert.notEqual(app2.hash, app1.hash, "the app is the new commit's, not the old version stamped with it");
    assert.equal(app2.count, 2);
    assert.equal(app2.upstream?.commit, p.commit);
    const flow2 = await flowAt();
    assert.deepEqual([flow2.label, flow2.count, flow2.hash], [flow1.label, 1, flow1.hash], "the workflow is not published again");
    assert.equal(flow2.upstream?.commit, p.commit, "stamped with the commit in place");

    // The remote changes the workflow alone.
    await pushElsewhere(remote.url, { "workflows/score.yaml": SCORE("acme/moon/score", "two") }, "the workflow alone");
    p = (await (await req("/packages/repos/acme/moon/pull", json({}))).json()) as PullResult;
    const flow3 = await flowAt();
    assert.notEqual(flow3.hash, flow1.hash);
    assert.equal(flow3.count, 2);
    const app3 = await appAt();
    assert.deepEqual([app3.label, app3.count, app3.hash], [app2.label, 2, app2.hash], "the app is not published again");
    assert.equal(app3.upstream?.commit, p.commit);
    // Nothing here reads as edited.
    const view = (await (await req("/packages/repos/acme/moon")).json()) as RepoView;
    assert.deepEqual([view.added, view.forked], [[], []]);
  });

  it("keeps the rule for a package installed the ordinary way, and puts it back when the repo is closed", async () => {
    // Installed from a file: a new name under it is refused, with the way to add one.
    const dir = join(root, "plain");
    await write(dir, { "strut.yaml": "package: acme/plain\nversion: 1.0.0\n", "workflows/one.yaml": SCORE("acme/plain/one", "1") });
    assert.equal((await req("/packages/install", json({ ref: `file:${dir}` }))).status, 201);
    const refused = await publish("acme/plain/two", "2");
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: string }).error, /package_conflict: acme\/plain\/two is under acme\/plain, an installed package.*open its git repository here \(Packages → Repos\)/);

    // An open repo takes one; closed, the next new name is refused again.
    const remote = await moonRemote();
    await req("/packages/repos", json({ url: remote.url }));
    assert.equal((await publish("acme/moon/ghost", "boo")).status, 201);
    assert.equal((await req("/packages/repos/acme/moon", { method: "DELETE" })).status, 200);
    const again = await publish("acme/moon/spirit", "s");
    assert.equal(again.status, 400);
    assert.match(((await again.json()) as { error: string }).error, /package_conflict: acme\/moon\/spirit is under acme\/moon/);
    // What was added and not committed stays, a local item that can still be edited.
    assert.ok(await strut.workspace.getWorkflowMetadata("acme/moon/ghost"));
    await strut.workspace.publishWorkflowByContent("acme/moon/ghost", SCORE("acme/moon/ghost", "boo again"));
    // Opened again, the next Commit writes it.
    assert.equal((await req("/packages/repos", json({ url: remote.url }))).status, 201);
    const done = (await (await req("/packages/repos/acme/moon/commit", json({ message: "The ghost", branch: "main" }))).json()) as CommitResult;
    assert.deepEqual(done.stamped, [{ kind: "workflow", name: "acme/moon/ghost" }]);
    assert.match(remoteFile(remote.dir, "main", "workflows/ghost.yaml"), /"boo again"/);
  });
});

describe("a name taken twice", () => {
  let strut: Strut;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-repos-twice-"));
    strut = await boot(join(root, "ws"));
  });
  afterEach(async () => {
    await strut.close?.();
    await rm(root, { recursive: true, force: true });
  });
  const req = (path: string, init?: RequestInit) => strut.app.request(path, init);
  /** The package acme/moon as a folder, installed the ordinary way from `file:`. */
  const plainMoon = async (message: string) => {
    const dir = join(root, `plain-${++n}`);
    await write(dir, { "strut.yaml": "package: acme/moon\nversion: 0.1.0\n", "workflows/score.yaml": SCORE("acme/moon/score", message) });
    return `file:${dir}`;
  };
  const emptyLog = (dir: string) => spawnSync("git", ["--git-dir", dir, "log", "--oneline", "--all"], { encoding: "utf8" }).stdout.trim();

  it("a first Open refuses items made here under the package's name, and keeps nothing", async () => {
    await strut.workspace.publishWorkflowByContent("acme/moon/score", SCORE("acme/moon/score", "mine"));
    await strut.workspace.publishWorkflowByContent("acme/moon/extra", SCORE("acme/moon/extra", "mine too"));
    const remote = await moonRemote();
    const res = await req("/packages/repos", json({ url: remote.url }));
    assert.equal(res.status, 409);
    const error = ((await res.json()) as { error: string }).error;
    assert.match(error, /package_conflict: .*the workflow acme\/moon\/extra is a local one under acme\/moon\//);
    assert.match(error, /the workflow acme\/moon\/score is a local one/);
    // Nothing kept: the local items as they were, no repo, no working copy.
    const meta = (await strut.workspace.getWorkflowMetadata("acme/moon/score"))!;
    assert.deepEqual(Object.keys(meta.versions), ["v1"]);
    assert.match(await strut.workspace.getWorkflowSource("acme/moon/score", "v1"), /"mine"/);
    assert.deepEqual(((await (await req("/packages/repos")).json()) as { repos: unknown[] }).repos, []);
    assert.equal(existsSync(join(root, "ws", "packages", "work", "acme", "moon")), false);
  });

  it("while a repo is open, no other door writes or removes its package", async () => {
    const remote = await moonRemote();
    assert.equal((await req("/packages/repos", json({ url: remote.url }))).status, 201);
    const other = await plainMoon("other");
    // A person's install of the same name.
    const installed = await req("/packages/install", json({ ref: other }));
    assert.equal(installed.status, 409);
    assert.match(((await installed.json()) as { error: string }).error, /package_repo_owned: acme\/moon is opened here as a git repo/);
    // The distro's (a subscription, a served box).
    await assert.rejects(strut.packages.install(other, { door: "distro" }), /package_repo_owned/);
    // An uninstall.
    const gone = await req("/packages/acme/moon", { method: "DELETE" });
    assert.equal(gone.status, 409);
    assert.match(((await gone.json()) as { error: string }).error, /package_repo_owned/);
    const meta = (await strut.workspace.getWorkflowMetadata("acme/moon/score"))!;
    assert.match(await strut.workspace.getWorkflowSource("acme/moon/score", meta.active), /"one"/, "the repo's, untouched");
    // Closed, it uninstalls; then the same name installs from elsewhere.
    assert.equal((await req("/packages/repos/acme/moon", { method: "DELETE" })).status, 200);
    assert.equal((await req("/packages/acme/moon", { method: "DELETE" })).status, 200);
    assert.equal((await req("/packages/install", json({ ref: other }))).status, 201);
  });

  it("Create repo refuses a name installed here before pushing anything", async () => {
    await strut.workspace.publishWorkflowByContent("hello", SCORE("hello", "hi"));
    assert.equal((await req("/packages/install", json({ ref: await plainMoon("plain") }))).status, 201);
    const remote = await bareRemote();
    const installedHere = await req("/packages/repos/create", json({ url: remote.url, package: "acme/moon", version: "1.0.0", workflows: ["hello"] }));
    assert.equal(installedHere.status, 409);
    assert.match(((await installedHere.json()) as { error: string }).error, /package_conflict: acme\/moon is installed here already \(from file:.*Create repo makes a NEW package/);
    assert.equal(emptyLog(remote.dir), "", "nothing pushed");
  });

  it("Create repo takes items started here under the package's own name, in place: no copy, no rename, nothing to retire", async () => {
    await strut.workspace.publishWorkflowByContent("acme/made/hello", SCORE("acme/made/hello", "made"));
    const remote = await bareRemote();
    const created = await req("/packages/repos/create", json({ url: remote.url, package: "acme/made", version: "1.0.0", workflows: ["acme/made/hello"] }));
    assert.equal(created.status, 201, await created.clone().text());
    const view = (await created.json()) as RepoView & { originals: unknown[] };
    assert.deepEqual(view.originals, [], "nothing bare to retire");
    assert.match(remoteFile(remote.dir, "main", "workflows/hello.yaml"), /"made"/);
    // The item is the package's now, at the commit: no pending edit, one version.
    assert.deepEqual([view.added, view.forked, view.deleted], [[], [], []]);
    const meta = (await strut.workspace.getWorkflowMetadata("acme/made/hello"))!;
    assert.deepEqual(Object.keys(meta.versions), ["v1"]);
    assert.equal(meta.versions[meta.active]!.source, "repo");
    const pkg = ((await (await req("/packages")).json()) as { packages: InstalledPackage[] }).packages.find((p) => p.package === "acme/made");
    assert.equal(pkg?.door, "repo");
  });
});

describe("moving a package to a repo", () => {
  let strut: Strut;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-repos-move-"));
    strut = await boot(join(root, "ws"));
  });
  afterEach(async () => {
    await strut.close?.();
    await rm(root, { recursive: true, force: true });
  });
  const req = (path: string, init?: RequestInit) => strut.app.request(path, init);
  const pkgOf = async (name: string): Promise<InstalledPackage | undefined> =>
    ((await (await req("/packages")).json()) as { packages: InstalledPackage[] }).packages.find((p) => p.package === name);
  /** acme/moon installed from a folder with what moonRemote's first commit holds. */
  const installMoon = async () => {
    const dir = join(root, `moon-${++n}`);
    await write(dir, { "strut.yaml": "package: acme/moon\nversion: 0.1.0\n", "README.md": "# Moon\n", "workflows/score.yaml": SCORE("acme/moon/score", "one") });
    const res = await req("/packages/install", json({ ref: `file:${dir}` }));
    assert.equal(res.status, 201, await res.clone().text());
  };
  /** Edit the installed workflow here: a fork. */
  const fork = async (to: string) => {
    const res = await req("/steps/meta%2Fedit-workflow/run", json({ config: { name: "acme/moon/score", edits: [{ old: '"one"', new: JSON.stringify(to) }] } }));
    const body = (await res.json()) as { status?: string; error?: unknown };
    assert.equal(body.status, "success", JSON.stringify(body.error));
  };
  const activeSource = async () => {
    const meta = (await strut.workspace.getWorkflowMetadata("acme/moon/score"))!;
    return strut.workspace.getWorkflowSource("acme/moon/score", meta.active);
  };

  it("opens the package's repository in place over an install edited here: the edit stays active as the repo's pending edit, and the first Commit pushes it", async () => {
    await installMoon();
    await fork("mine");
    assert.equal((await pkgOf("acme/moon"))?.door, "install");
    const before = (await (await req("/steps/meta%2Flist-workflows/run", json({ config: { query: "acme/moon" } }))).json()) as { output: { workflows: Array<{ name: string; origin?: string }> } };
    assert.equal(before.output.workflows.find((w) => w.name === "acme/moon/score")?.origin, "package acme/moon");
    // A plain Open is refused, and names the way that keeps the edit.
    const remote = await moonRemote();
    const plain = await req("/packages/repos", json({ url: remote.url }));
    assert.equal(plain.status, 409);
    assert.match(((await plain.json()) as { error: string }).error, /move it to its repo \(Packages → Move to a repo\)/);

    const moved = await req("/packages/repos/adopt", json({ package: "acme/moon", url: remote.url }));
    assert.equal(moved.status, 201, await moved.clone().text());
    const view = (await moved.json()) as RepoView & { seeded: boolean };
    assert.equal(view.seeded, false);
    assert.equal(view.commit, git(remote.dir, "rev-parse", "main"));
    assert.deepEqual(view.forked, [{ kind: "workflow", name: "acme/moon/score" }]);
    assert.deepEqual([view.added, view.deleted], [[], []]);
    // The package is the repo's now; the edit is still what runs.
    const pkg = await pkgOf("acme/moon");
    assert.equal(pkg?.door, "repo");
    assert.equal(pkg?.items.find((i) => i.name === "acme/moon/score")?.modified, true);
    assert.match(await activeSource(), /"mine"/);
    // Its workflow and the package's line say where a change to it goes.
    const listed = (await (await req("/steps/meta%2Flist-workflows/run", json({ config: { query: "acme/moon" } }))).json()) as { output: { workflows: Array<{ name: string; origin?: string }> } };
    assert.match(listed.output.workflows.find((w) => w.name === "acme/moon/score")?.origin ?? "", /^repo .*remote-\d+, opened here$/);
    const recent = (await (await req("/steps/package%2Frecent/run", json({ config: {} }))).json()) as { output: { items: Array<{ name: string; what?: string }> } };
    assert.match(recent.output.items.find((i) => i.name === "acme/moon")?.what ?? "", /^repo .*, opened here; 1 edited here \(score\); v0\.1\.0$/);
    // Another door may no longer write it.
    const again = await req("/packages/install", json({ ref: `file:${join(root, `moon-${n - 1}`)}` }));
    assert.equal(again.status, 409);

    // The first Commit pushes the edit, and it is no fork any more.
    const done = (await (await req("/packages/repos/acme/moon/commit", json({ message: "Mine", branch: "mine" }))).json()) as CommitResult;
    assert.equal(done.committed, true);
    assert.match(remoteFile(remote.dir, "mine", "workflows/score.yaml"), /"mine"/);
    assert.match(remoteFile(remote.dir, "main", "workflows/score.yaml"), /"one"/, "main is untouched");
    const after = (await (await req("/packages/repos/acme/moon")).json()) as RepoView;
    assert.deepEqual(after.forked, []);
  });

  it("keeps the commit message saved before the move, for the first Commit", async () => {
    await installMoon();
    await fork("mine");
    const saved = await req("/steps/package%2Fcommit-message/run", json({ config: { package: "acme/moon", message: "Say mine" } }));
    const body = (await saved.json()) as { status?: string; output?: { changed: string[]; next?: string }; error?: unknown };
    assert.equal(body.status, "success", JSON.stringify(body.error));
    assert.deepEqual(body.output?.changed, ["acme/moon/score"]);
    assert.match(body.output?.next ?? "", /package\/move-to-repo/);
    const remote = await moonRemote();
    const view = (await (await req("/packages/repos/adopt", json({ package: "acme/moon", url: remote.url }))).json()) as RepoView;
    assert.equal(view.message, "Say mine");
  });

  it("moves an install edited here to an EMPTY repository: the release as installed is its first commit, the edit pending", async () => {
    await installMoon();
    await fork("mine");
    const remote = await bareRemote();
    const moved = await req("/packages/repos/adopt", json({ package: "acme/moon", url: remote.url }));
    assert.equal(moved.status, 201, await moved.clone().text());
    const view = (await moved.json()) as RepoView & { seeded: boolean };
    assert.equal(view.seeded, true);
    assert.match(remoteFile(remote.dir, "main", "workflows/score.yaml"), /"one"/, "the release, not the edit");
    assert.deepEqual(view.forked, [{ kind: "workflow", name: "acme/moon/score" }]);
    assert.match(await activeSource(), /"mine"/);
  });

  it("refuses a repository whose history does not hold the package as installed, and changes nothing", async () => {
    await installMoon();
    await fork("mine");
    const remote = await moonRemote();
    await pushElsewhere(remote.url, { "workflows/score.yaml": SCORE("acme/moon/score", "theirs") }, "theirs");
    const res = await req("/packages/repos/adopt", json({ package: "acme/moon", url: remote.url }));
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /package_repo_unrelated: .* does not hold acme\/moon as it is installed here/);
    assert.equal((await pkgOf("acme/moon"))?.door, "install");
    assert.deepEqual(((await (await req("/packages/repos")).json()) as { repos: unknown[] }).repos, []);
    assert.match(await activeSource(), /"mine"/);
  });

  it("refuses package/move-to-repo outside an accepted proposal", async () => {
    await installMoon();
    const remote = await moonRemote();
    const res = await req("/steps/package%2Fmove-to-repo/run", json({ config: { package: "acme/moon", url: remote.url } }));
    const body = (await res.json()) as { status?: string; error?: { message?: string } | string };
    assert.notEqual(body.status, "success");
    assert.match(JSON.stringify(body.error), /runs only as a proposal a person accepted/);
    const door = (strut.services as { packages: { moveToRepo(p: string, o: { proposal: string; url: string }): Promise<unknown> } }).packages.moveToRepo;
    await assert.rejects(door("acme/moon", { proposal: "nope", url: remote.url }), /package_move_needs_person/);
    assert.equal((await pkgOf("acme/moon"))?.door, "install");
  });

  it("leaves a FOLLOWED package alone: its lines name the repository and branch it follows, a change to it is a code change there, and it is never moved", async () => {
    const remote = await moonRemote();
    assert.equal((await req("/packages/subscriptions/moon", json({ ref: `git+${remote.url}@main` }, "PUT"))).status, 200);
    const synced = await req("/packages/subscriptions/moon/sync", { method: "POST" });
    assert.equal(synced.status, 200, await synced.clone().text());
    assert.equal((await pkgOf("acme/moon"))?.door, "distro");

    // Its workflow's line and the package's own name where a change goes.
    const listed = (await (await req("/steps/meta%2Flist-workflows/run", json({ config: { query: "acme/moon" } }))).json()) as { output: { workflows: Array<{ name: string; origin?: string }> } };
    assert.match(listed.output.workflows.find((w) => w.name === "acme/moon/score")?.origin ?? "", /^package acme\/moon, followed from \S*remote-\d+ \(main\)$/);
    const recent = (await (await req("/steps/package%2Frecent/run", json({ config: {} }))).json()) as { output: { items: Array<{ name: string; what?: string }> } };
    assert.match(recent.output.items.find((i) => i.name === "acme/moon")?.what ?? "", /^followed from \S*remote-\d+ \(main\); v0\.1\.0$/);

    // Never moved to a repo, and no commit message waits for one: each says it is a code change.
    const moved = await req("/packages/repos/adopt", json({ package: "acme/moon", url: remote.url }));
    assert.equal(moved.status, 409);
    assert.match(((await moved.json()) as { error: string }).error, /^package_distro_owned: .*a code change in the repository it follows/);
    const said = (await (await req("/steps/package%2Fcommit-message/run", json({ config: { package: "acme/moon", message: "Mine" } }))).json()) as { status?: string; error?: unknown };
    assert.notEqual(said.status, "success");
    assert.match(JSON.stringify(said.error), /package_distro_owned: acme\/moon is followed here from \S*remote-\d+ \(main\).*a code change in \S*remote-\d+ \(`Code Change`\)/);
    const card = await moveToRepo.describe!({ package: "acme/moon", url: remote.url }, { services: strut.services } as never);
    assert.match(card.summary ?? "", /is followed here .*it is not moved to a repo/);
    assert.equal((await pkgOf("acme/moon"))?.door, "distro");
  });
});
