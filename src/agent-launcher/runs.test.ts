import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { buildAuthoringCapability } from "../authoring.js";
import { MemoryChatStore } from "../chat-store.js";
import { createStrut } from "../createStrut.js";
import { buildTools } from "../ai/tools.js";
import exec from "../steps/core/exec.js";
import { shellOf } from "../steps/lib/git/_shared.js";
import { resolveAppPath } from "../steps/lib/app/_shared.js";
import { WorkspaceManager } from "../workspace.js";
import { fileArtifactsCapability, shellCapability, type ShellCapability } from "../capabilities.js";
import { defineStep, flow, step, type StepRegistry } from "../core.js";
import { jobRoot, removeJobRepo } from "../jobs.js";
import { RunController } from "../run-control.js";
import { runWorkflow } from "../runner.js";
import { startLocal, type SandboxFor } from "../shell.js";
import { cacheFor, cachePath, fetchCache, parseRepo } from "../steps/lib/git/_shared.js";
import { createRegistry } from "../steps/registry.js";
import { MemoryRunStore } from "../store.js";
import { createLauncher, type Launcher } from "./launcher.js";
import { READS_MAX, launcherMode, launcherModeAtBoot, launcherSettings, sandboxRule, stepStart } from "./runs.js";
import { serveLauncher } from "./socket.js";
import type { LauncherSettings, SandboxRequest } from "./shape.js";

/**
 * Container mode in the run (plans/agent-containers.md §2.2), offline: the
 * rule over a fake launcher whose "sandbox" starts its programs as local
 * children. What Docker does is the live suite's (runs.live.test.ts).
 */

/** A launcher that records each sandbox it is asked for and each program
 *  started in one, or refuses with `fail`. An agent program (under
 *  /opt/agents) runs as `true`; `agents` is its fill. */
function fakeLauncher(fail?: string, agents: () => Promise<void> = async () => {}) {
  const made: SandboxRequest[] = [];
  const removed: string[] = [];
  const started: Array<{ run: string; cmd: string; cwd: string }> = [];
  const launcher: Launcher = {
    agents,
    async sandbox(req) {
      made.push(req);
      if (fail) throw new Error(fail);
      return {
        name: `strut-sandbox-${req.run}`,
        folders: [],
        start: (p) => {
          started.push({ run: req.run, cmd: p.cmd, cwd: p.cwd });
          return startLocal(p.cmd.startsWith("/opt/agents/") ? { ...p, cmd: "true", args: [] } : p);
        },
        remove: async () => void removed.push(req.run),
      };
    },
    async sweep() {
      return [];
    },
  };
  return { launcher, made, removed, started };
}

const noop = defineStep({ type: "test/noop", input: z.any(), output: z.any(), async run() {
  return 1;
} });
const boom = defineStep({ type: "test/boom", input: z.any(), output: z.any(), async run() {
  throw new Error("boom");
} });
/** Reads the shell's failure as a result, as an agent's bash does. */
const swallow = defineStep({ type: "test/swallow", input: z.any(), output: z.any(), async run(_cfg, ctx) {
  const shell = (ctx.services as { shell: ShellCapability }).shell;
  return shell({ cmd: "true", cwd: ctx.sandbox!.folders[0]! }).then(
    () => "ran",
    (e: Error) => `swallowed: ${e.message}`,
  );
} });
let afterSwallow = 0;
const counted = defineStep({ type: "test/counted", input: z.any(), output: z.any(), async run() {
  afterSwallow++;
  return afterSwallow;
} });
/** Cancels its own run, as a person's cancel would. */
let cancelWith: RunController | undefined;
const cancel = defineStep({ type: "test/cancel", input: z.any(), output: z.any(), async run(_cfg, ctx) {
  cancelWith!.cancel();
  await ctx.control?.checkpoint();
  return 1;
} });

const echo = (id: string) => step(id, "exec", { cmd: "sh", args: ["-c", "pwd"] });

describe("STRUT_AGENT_LAUNCHER", () => {
  it("unset is local mode, docker or a socket's path is container mode, anything else is refused", () => {
    assert.equal(launcherMode({}), "local");
    assert.equal(launcherMode({ STRUT_AGENT_LAUNCHER: "" }), "local");
    assert.equal(launcherMode({ STRUT_AGENT_LAUNCHER: " docker " }), "docker");
    assert.equal(launcherMode({ STRUT_AGENT_LAUNCHER: "/run/strut/launcher.sock" }), "/run/strut/launcher.sock");
    assert.throws(() => launcherMode({ STRUT_AGENT_LAUNCHER: "podman" }), /not a mode/);
  });

  it("container mode doesn't boot without STRUT_API_KEY, in either form", () => {
    assert.equal(launcherModeAtBoot({}), "local");
    for (const v of ["docker", "/run/strut/launcher.sock"]) {
      assert.throws(() => launcherModeAtBoot({ STRUT_AGENT_LAUNCHER: v }), /needs STRUT_API_KEY/);
      assert.equal(launcherModeAtBoot({ STRUT_AGENT_LAUNCHER: v, STRUT_API_KEY: "k" }), v);
    }
  });

  it("the launcher's settings: Docker's Unix socket, strut's image, the custom steps folder", () => {
    const s = launcherSettings("/data", {});
    assert.equal(s.socketPath, "/var/run/docker.sock");
    assert.equal(s.image, "ghcr.io/stakwork/strut:stable");
    assert.equal(s.stepsDir, "/data/steps");
    assert.equal(launcherSettings("/data", { DOCKER_HOST: "unix:///run/user/1000/docker.sock" }).socketPath, "/run/user/1000/docker.sock");
    assert.equal(launcherSettings("/data", { STRUT_SANDBOX_IMAGE: "ghcr.io/stakwork/strut:abc123" }).image, "ghcr.io/stakwork/strut:abc123");
    assert.throws(() => launcherSettings("/data", { DOCKER_HOST: "tcp://10.0.0.1:2375" }), /Unix socket/);
  });
});

describe("a sandbox for each run (container mode, a fake launcher)", () => {
  let dir: string;
  let registry: StepRegistry;
  let settings: LauncherSettings;
  before(async () => {
    registry = await createRegistry([noop, boom, swallow, counted, cancel]);
  });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "strut-runs-"));
    settings = launcherSettings(join(dir, "data"), {});
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const bag = (launcher: Launcher) => ({
    shell: shellCapability(),
    artifacts: fileArtifactsCapability(join(settings.dataDir, "artifacts")),
    dataDir: settings.dataDir,
    sandboxFor: sandboxRule(launcher, settings),
  });

  it("an agent program waits for the agent programs to be filled; a fill that fails fails that program alone", async () => {
    const order: string[] = [];
    let fails = true;
    const fake = fakeLauncher(undefined, async () => {
      order.push("fill");
      if (fails) throw new Error("installing the agent programs into strut-agents-0123456789ab failed (exit 1): npm error 404");
    });
    let failure: Error | undefined;
    const box = sandboxRule(fake.launcher, settings)({ run: "ag1", onFailure: (e) => (failure = e) });
    const cwd = box.folders[0]!;
    mkdirSync(cwd, { recursive: true });
    const agent = { cmd: "/opt/agents/node_modules/.bin/claude-agent-acp", args: [], cwd };
    await assert.rejects(box.start(agent).exit, /^Error: the agent programs are not installed: installing the agent programs into strut-agents-0123456789ab failed/);
    assert.equal(failure, undefined, "the run's sandbox is fine");
    assert.deepEqual(fake.started, [], "the agent never started");
    assert.deepEqual(await box.start({ cmd: "true", args: [], cwd }).exit, { code: 0, signal: null }, "another program starts as ever");
    fails = false;
    order.push("start");
    assert.deepEqual(await box.start(agent).exit, { code: 0, signal: null });
    assert.deepEqual(order, ["fill", "start", "fill"]);
    assert.deepEqual(fake.started.map((s) => s.cmd), ["true", "/opt/agents/node_modules/.bin/claude-agent-acp"]);
    await box.remove();
  });

  it("a run that starts no program has none", async () => {
    const fake = fakeLauncher();
    const res = await runWorkflow(flow("no-programs", { input: z.any(), steps: [step("a", "test/noop", {})] }), {}, registry, { services: bag(fake.launcher) });
    assert.equal(res.status, "success");
    assert.deepEqual(fake.made, []);
  });

  it("its programs start in its own sandbox, made once on its job and person, removed when it ends", async () => {
    const fake = fakeLauncher();
    const services = bag(fake.launcher);
    const res = await runWorkflow(flow("two-programs", { input: z.any(), steps: [echo("a"), echo("b")] }), {}, registry, {
      services,
      job: "review/42",
      actor: "ann@example.com",
    });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    assert.deepEqual(fake.made, [{ run: res.runId, job: "review/42", person: "ann@example.com" }]);
    assert.deepEqual(fake.started.map((s) => s.run), [res.runId, res.runId]);
    assert.deepEqual(fake.removed, [res.runId]);
    // The launcher's run folder is where the run's artifacts are.
    const runFolder = await services.artifacts.dir(res.runId);
    assert.equal(fake.started[0]!.cwd, runFolder);
    assert.equal(runFolder, join(settings.dataDir, "artifacts", res.runId));
    // Docker mounts only what exists: the job's folder is made.
    assert.ok(existsSync(jobRoot(settings.dataDir, "review/42")));
  });

  it("a public run gets no person's home", async () => {
    const fake = fakeLauncher();
    await runWorkflow(flow("public", { input: z.any(), steps: [echo("a")] }), {}, registry, { services: bag(fake.launcher), actor: "visitor:abc", origin: "public" });
    assert.equal(fake.made[0]!.person, undefined);
  });

  it("is removed however the run ends: an error, a cancel", async () => {
    const fake = fakeLauncher();
    const failed = await runWorkflow(flow("fails", { input: z.any(), steps: [echo("a"), step("b", "test/boom", {})] }), {}, registry, { services: bag(fake.launcher) });
    assert.equal(failed.status, "error");
    cancelWith = new RunController("c1", "cancels");
    const cancelled = await runWorkflow(flow("cancels", { input: z.any(), steps: [echo("a"), step("b", "test/cancel", {})] }), {}, registry, {
      runId: "c1",
      services: bag(fake.launcher),
      controller: cancelWith,
    });
    assert.equal(cancelled.status, "cancelled");
    assert.deepEqual(fake.removed, [failed.runId, "c1"]);
  });

  it("one that can't start fails the run with no_sandbox:, and nothing starts locally", async () => {
    const fake = fakeLauncher("docker POST /containers/create: 404 No such image: ghcr.io/stakwork/strut:stable");
    const res = await runWorkflow(flow("no-image", { input: z.any(), steps: [echo("a")] }), {}, registry, { services: bag(fake.launcher) });
    assert.equal(res.status, "error");
    assert.match(res.error!.message, /^no_sandbox: docker POST \/containers\/create: 404 No such image/);
    assert.deepEqual(fake.started, []);
  });

  it("a step that reads the failure as a result still fails the run, which stops at its next checkpoint", async () => {
    const fake = fakeLauncher("docker POST /containers/create: 500 the daemon is down");
    afterSwallow = 0;
    const res = await runWorkflow(
      flow("swallows", { input: z.any(), steps: [step("a", "test/swallow", {}), step("b", "test/counted", {})] }),
      {},
      registry,
      { runId: "s1", services: bag(fake.launcher), controller: new RunController("s1", "swallows") },
    );
    assert.equal(res.status, "error");
    assert.match(res.error!.message, /^no_sandbox: .*the daemon is down/);
    assert.equal(afterSwallow, 0, "the run was stopped before its next step");
  });

  it("a child run gets a sandbox of its own, on the same job and person, gone when it ends", async () => {
    const fake = fakeLauncher();
    const services: Record<string, unknown> = bag(fake.launcher);
    services["authoring"] = buildAuthoringCapability({ workspace: undefined as never, store: new MemoryRunStore(), getRegistry: async () => registry, services });
    const res = await runWorkflow(
      flow("parent", {
        input: z.any(),
        steps: [echo("own"), step("child", "meta/run-step", { type: "exec", config: { cmd: "sh", args: ["-c", "pwd"] } })],
      }),
      {},
      registry,
      { services, job: "review/42", actor: "ann@example.com" },
    );
    assert.equal(res.status, "success", JSON.stringify(res.error));
    assert.equal(fake.made.length, 2);
    const child = fake.made[1]!;
    assert.notEqual(child.run, res.runId);
    assert.deepEqual({ job: child.job, person: child.person }, { job: "review/42", person: "ann@example.com" });
    assert.deepEqual(fake.removed, [child.run, res.runId], "the child's goes when the child ends");
    assert.equal(fake.started[1]!.cwd, join(settings.dataDir, "artifacts", child.run), "in its own run folder");
  });

  it("a program may start only in the sandbox's folders", async () => {
    const fake = fakeLauncher();
    const res = await runWorkflow(flow("outside", { input: z.any(), steps: [step("a", "exec", { cmd: "pwd", cwd: dir })] }), {}, registry, { services: bag(fake.launcher) });
    assert.equal(res.status, "error");
    assert.match(res.error!.message, /is not inside a mounted folder/);
    assert.deepEqual(fake.made, []);
  });

  it("the agent step refuses a working directory outside them (a host's own checkout)", async () => {
    const fake = fakeLauncher();
    const res = await runWorkflow(
      flow("agent-outside", { input: z.any(), steps: [step("a", "agent", { cwd: dir, system: "sys", prompt: "go", model: "claude-sonnet-4-5" })] }),
      {},
      registry,
      { services: bag(fake.launcher) },
    );
    assert.equal(res.status, "error");
    assert.match(res.error!.message, /agent: working directory .* is not inside a mounted folder: in container mode an agent works in its run's or its job's folder/);
  });

  it("mounts the jobs it is given read-only: never its own, only those there, the newest READS_MAX", async () => {
    const fake = fakeLauncher();
    for (const j of ["own", "j1", "j2"]) mkdirSync(jobRoot(settings.dataDir, j), { recursive: true });
    const box = sandboxRule(fake.launcher, settings)({ run: "r1", job: "own", reads: ["own", "j1", "missing", "j2", "j1"] });
    assert.deepEqual(box.folders.slice(2, 5), [jobRoot(settings.dataDir, "own"), jobRoot(settings.dataDir, "j1"), jobRoot(settings.dataDir, "j2")]);
    const p = box.start({ cmd: "true", args: [], cwd: jobRoot(settings.dataDir, "j1") }); // a program may start in one
    assert.deepEqual(await p.exit, { code: 0, signal: null });
    assert.deepEqual(fake.made[0], { run: "r1", job: "own", reads: ["j1", "j2"] });
    await box.remove();

    const many = Array.from({ length: READS_MAX + 5 }, (_, i) => `m${i}`);
    for (const j of many) mkdirSync(jobRoot(settings.dataDir, j), { recursive: true });
    const box2 = sandboxRule(fake.launcher, settings)({ run: "r2", reads: many });
    await box2.start({ cmd: "true", args: [], cwd: box2.folders[0]! }).exit.catch(() => {});
    assert.deepEqual(fake.made[1]!.reads, many.slice(-READS_MAX), "the newest, as the conversation's record lists them last");
    await box2.remove();
  });

  it("a stop asked for before the sandbox is there reaches the program; none starts after the run's end", async () => {
    const fake = fakeLauncher();
    const box = sandboxRule(fake.launcher, settings)({ run: "r1" });
    mkdirSync(box.folders[0]!, { recursive: true });
    const p = box.start({ cmd: "sleep", args: ["30"], cwd: box.folders[0]! });
    p.kill("SIGKILL");
    assert.deepEqual(await p.exit, { code: null, signal: "SIGKILL" });
    await box.remove();
    assert.throws(() => box.start({ cmd: "true", args: [], cwd: box.folders[0]! }), /^Error: no_sandbox: the run has ended/);
    assert.deepEqual(fake.removed, ["r1"]);
  });
});

describe("a journey's copy in container mode", () => {
  it("its runs' sandboxes are on its own folders, under strut's data folder, and are asked for by its name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strut-runs-copy-"));
    try {
      const fake = fakeLauncher();
      const settings = launcherSettings(dir, {});
      const rule = sandboxRule(fake.launcher, settings, { copy: "strut-journey-AbC123" });
      const box = rule({ run: "r1", job: "j" });
      const data = join(dir, "journeys", "strut-journey-AbC123", "data");
      assert.deepEqual(box.folders.slice(0, 4), [join(data, "artifacts", "r1"), join(data, "sandboxes", "r1"), join(data, "jobs", "j"), join(dir, "steps")]);
      mkdirSync(box.folders[0]!, { recursive: true });
      assert.deepEqual(await box.start({ cmd: "true", args: [], cwd: box.folders[0]! }).exit, { code: 0, signal: null });
      assert.deepEqual(fake.made, [{ run: "r1", copy: "strut-journey-AbC123", job: "j" }]);
      assert.throws(() => sandboxRule(fake.launcher, settings, { copy: "../jobs" }), /is not a journey's copy/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the chat builder's tools in container mode", () => {
  it("bash, the file tool and an app's path are all in the builder's own folder, and nothing of the data folder's is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strut-runs-builder-"));
    try {
      const cwd = join(dir, "artifacts", "chat-1");
      writeFileSync(join(dir, "secrets.json"), "{}");
      const box = { start: startLocal, folders: [cwd], sockets: dir, remove: async () => {} };
      const deps = { workspace: new WorkspaceManager(dir), registry: await createRegistry([]), store: new MemoryRunStore(), dataDir: dir, shell: { cwd, sandbox: <T,>(use: (b: typeof box) => Promise<T>) => use(box) } };
      const tools = buildTools(deps as never) as Record<string, { execute: (input: unknown) => Promise<unknown> }>;
      const edit = (input: object) => tools["str_replace_based_edit_tool"]!.execute(input);
      assert.match(String(await edit({ command: "create", path: "scratch/apps/a/app.yaml", file_text: "title: A\n" })), /Successfully created/);
      assert.deepEqual(await tools["bash"]!.execute({ command: "cat scratch/apps/a/app.yaml", timeoutMs: 30_000 }), { output: "title: A\n" });
      assert.equal(existsSync(join(cwd, "scratch", "apps", "a", "app.yaml")), true);
      for (const path of ["../../secrets.json", join(dir, "secrets.json"), join(dir, "steps", "custom", "x.ts")]) {
        assert.match(String(await edit({ command: "view", path })), /escapes the working directory/, path);
        assert.match(String(await edit({ command: "create", path, file_text: "x" })), /escapes the working directory/, path);
      }
      const ctx = { runId: "", services: { dataDir: dir }, sandbox: { folders: [cwd], sockets: cwd } } as never;
      assert.equal(await resolveAppPath(ctx, "scratch/apps/a"), join(realpathSync(cwd), "scratch", "apps", "a"));
      await assert.rejects(resolveAppPath(ctx, "../../steps"), /leaves the chat's directory/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("git in container mode", () => {
  it("git/checkout keeps a remote's cache in the folder its working copy is in", () => {
    const r = parseRepo("https://github.com/stakwork/strut");
    const root = "/data/jobs/review%2F42";
    assert.equal(cacheFor({ sandbox: { folders: [], sockets: "" } } as never, "/data", root, r), `${root}/.git-cache/github.com/stakwork/strut.git`);
    assert.equal(cacheFor({} as never, "/data", root, r), cachePath("/data", r));
  });

  it("the job sweep removes such a cache with its working copy and runs no git", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strut-runs-git-"));
    try {
      const root = join(dir, "jobs", "review");
      const cache = join(root, ".git-cache", "github.com", "stakwork", "strut.git");
      mkdirSync(join(root, "strut"), { recursive: true });
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(root, "notes.md"), "kept\n");
      const calls: unknown[] = [];
      await removeJobRepo(async (req) => (calls.push(req), { code: 0, signal: null, stdout: "", stderr: "", truncated: false, timedOut: false, durationMs: 0 }), join(root, "strut"), cache);
      assert.deepEqual(calls, []);
      assert.equal(existsSync(join(root, "strut")), false);
      assert.equal(existsSync(join(root, ".git-cache")), false, "its empty folders go too");
      assert.equal(existsSync(join(root, "notes.md")), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A shell that runs nothing and records what it was asked. */
  const recording = () => {
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const shell: ShellCapability = async (req) => (
      calls.push({ args: req.args ?? [], cwd: req.cwd ?? "" }),
      { code: 0, signal: null, stdout: "", stderr: "", truncated: false, timedOut: false, durationMs: 0 }
    );
    return { calls, shell };
  };

  it("the sweep follows no link the sandbox left on the way to a cache, or in a working copy's place", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strut-runs-git-"));
    try {
      const root = join(dir, "jobs", "review");
      // What the links lead to: another job's cache, strut's own files.
      const elsewhere = join(dir, "elsewhere");
      mkdirSync(join(elsewhere, "strut.git"), { recursive: true });
      writeFileSync(join(elsewhere, "strut.git", "HEAD"), "ref: refs/heads/main\n");
      mkdirSync(join(elsewhere, "copy"));
      writeFileSync(join(elsewhere, "copy", "keep.md"), "kept\n");
      mkdirSync(join(root, ".git-cache", "github.com"), { recursive: true });
      symlinkSync(elsewhere, join(root, ".git-cache", "github.com", "stakwork"));
      symlinkSync(join(elsewhere, "copy"), join(root, "strut"));
      const { calls, shell } = recording();
      await removeJobRepo(shell, join(root, "strut"), join(root, ".git-cache", "github.com", "stakwork", "strut.git"));
      assert.deepEqual(calls, []);
      assert.equal(existsSync(join(elsewhere, "strut.git", "HEAD")), true, "the cache a link leads to stays");
      assert.equal(existsSync(join(elsewhere, "copy", "keep.md")), true, "what the working copy's link leads to stays");
      assert.throws(() => lstatSync(join(root, ".git-cache")), /ENOENT/);
      assert.throws(() => lstatSync(join(root, "strut")), /ENOENT/, "the link itself goes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("git, in the sandbox, makes the cache: strut opens nothing on the way to it, where the sandbox may have left a link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strut-runs-git-"));
    try {
      const root = join(dir, "jobs", "review");
      // No HEAD: strut's own clean-up of a half-made cache would remove it.
      const elsewhere = join(dir, "elsewhere");
      mkdirSync(join(elsewhere, "strut.git"), { recursive: true });
      writeFileSync(join(elsewhere, "strut.git", "notes.md"), "not a cache\n");
      mkdirSync(join(root, ".git-cache", "github.com"), { recursive: true });
      symlinkSync(elsewhere, join(root, ".git-cache", "github.com", "stakwork"));
      const cache = join(root, ".git-cache", "github.com", "stakwork", "strut.git");
      const { calls, shell } = recording();
      await fetchCache(shell, cache, "https://github.com/stakwork/strut", {}, root);
      assert.equal(existsSync(join(elsewhere, "strut.git", "notes.md")), true);
      assert.deepEqual(readdirSync(elsewhere), ["strut.git"]);
      assert.deepEqual(calls[0]!.args.slice(-4), ["init", "--bare", "--quiet", cache]);
      assert.equal(calls[0]!.cwd, root);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a kept checkout through the run's sandbox: its cache is made in the job's folder, and the next run fetches into it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strut-runs-git-"));
    try {
      const sh = (args: string[], cwd: string) => {
        const r = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
        return r.stdout.trim();
      };
      const origin = join(dir, "origin");
      mkdirSync(origin);
      sh(["init", "-q", "-b", "main"], origin);
      writeFileSync(join(origin, "README.md"), "# hello\n");
      sh(["add", "-A"], origin);
      sh(["commit", "-q", "-m", "init"], origin);
      const url = `file://${origin}`;

      const settings = launcherSettings(join(dir, "data"), {});
      const fake = fakeLauncher();
      const registry = await createRegistry([]);
      const services = {
        shell: shellCapability(),
        artifacts: fileArtifactsCapability(join(settings.dataDir, "artifacts")),
        dataDir: settings.dataDir,
        sandboxFor: sandboxRule(fake.launcher, settings),
      };
      const co = flow("co", { input: z.any(), steps: [step("co", "git/checkout", { repo: url, workdir: "j" })] });
      const root = jobRoot(settings.dataDir, "j");
      const cache = cacheFor({ sandbox: { folders: [], sockets: "" } } as never, settings.dataDir, root, parseRepo(url));

      const first = await runWorkflow(co, {}, registry, { services, job: "j" });
      assert.equal(first.status, "success", JSON.stringify(first));
      assert.equal(existsSync(join(cache, "HEAD")), true);
      assert.equal(existsSync(join(root, "origin", "README.md")), true);
      assert.ok(fake.started.length > 0 && fake.started.every((s) => s.run === first.runId), "every git command in the run's sandbox");
      assert.ok(fake.started.some((s) => s.cmd === "git" && s.cwd === root), "git init, in the job's folder");

      writeFileSync(join(origin, "more.md"), "more\n");
      sh(["add", "-A"], origin);
      sh(["commit", "-q", "-m", "more"], origin);
      const second = await runWorkflow(co, {}, registry, { services, job: "j" });
      assert.equal(second.status, "success", JSON.stringify(second));
      assert.equal(sh(["--git-dir", cache, "rev-parse", "refs/remotes/origin/main"], dir), sh(["rev-parse", "HEAD"], origin));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createStrut in container mode", () => {
  const withEnv = async (env: Record<string, string>, body: () => Promise<void>) => {
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      await body();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
  const boot = (dir: string) =>
    createStrut({ workspace: new WorkspaceManager(dir), dataDir: dir, serveUi: false, enableChat: false, scheduler: false, systemWorkflows: false, job: false, orchestrator: false, builder: false, autoResume: false });

  it("a value it doesn't know stops the boot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strut-runs-boot-"));
    try {
      await withEnv({ STRUT_AGENT_LAUNCHER: "podman" }, () => assert.rejects(boot(dir), /STRUT_AGENT_LAUNCHER="podman" is not a mode/));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a step with no sandbox starts nothing: never a local child", async () => {
    await withEnv({ STRUT_AGENT_LAUNCHER: "docker" }, async () => {
      assert.throws(() => stepStart(undefined), /^Error: no_sandbox: /);
      assert.equal(stepStart({ startProgram: startLocal }), startLocal);
      const ctx = { runId: "r", path: "x", services: { shell: shellCapability() } } as never;
      assert.throws(() => shellOf(ctx), /^Error: no_sandbox: /);
      await assert.rejects(exec.run(exec.input.parse({ cmd: "true", cwd: "/" }), ctx) as Promise<unknown>, /^Error: no_sandbox: /);
    });
    assert.equal(stepStart(undefined), startLocal, "local mode");
  });

  it("a chat turn's bash: one sandbox for the turn, on the chat's own folder, removed when the turn ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strut-runs-chat-"));
    // A model that runs `bash` twice, then answers; each turn the same.
    const sse = (o: unknown) => `event: ${(o as { type: string }).type}\ndata: ${JSON.stringify(o)}\n\n`;
    const start = (n: number) => sse({ type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
    const bash = (n: number, command: string) =>
      start(n) +
      sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${n}`, name: "bash", input: {} } }) +
      sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command }) } }) +
      sse({ type: "content_block_stop", index: 0 }) +
      sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } }) +
      sse({ type: "message_stop" });
    const text = (n: number) =>
      start(n) +
      sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
      sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }) +
      sse({ type: "content_block_stop", index: 0 }) +
      sse({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }) +
      sse({ type: "message_stop" });
    let calls = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const n = calls++ % 3;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(n === 0 ? bash(calls, "echo one > one.txt") : n === 1 ? bash(calls, "cat one.txt") : text(calls));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    // A stand-in rule: records each sandbox asked for, starts its programs here.
    const asked: string[] = [];
    const removed: string[] = [];
    const started: string[] = [];
    const sandboxFor: SandboxFor = ({ run }) => {
      asked.push(run);
      const folder = join(dir, "artifacts", run);
      return {
        start: (p) => {
          mkdirSync(folder, { recursive: true });
          started.push(run);
          return startLocal(p);
        },
        folders: [folder],
        sockets: join(dir, "sandboxes", run),
        remove: async () => void removed.push(run),
      };
    };
    const chatStore = new MemoryChatStore();
    try {
      await withEnv({ ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, AI_SDK_LOG_WARNINGS: "false" }, async () => {
        const strut = await createStrut({ workspace: new WorkspaceManager(dir), dataDir: dir, chatStore, chatModel: "anthropic/claude-sonnet-4-5", services: { sandboxFor }, serveUi: false, scheduler: false, systemWorkflows: false, job: false, orchestrator: false, builder: false, autoResume: false });
        try {
          const settled = async (chatId: string) => {
            for (let i = 0; i < 400; i++) {
              const m = await chatStore.getMeta(chatId);
              if (m && m.status !== "live") return m.status;
              await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error(`chat ${chatId} never settled`);
          };
          const post = (body: object) => strut.app.request("/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
          const { chatId } = (await (await post({ message: "go" })).json()) as { chatId: string };
          assert.equal(await settled(chatId), "done");
          const run = `chat-${chatId}`;
          assert.deepEqual(asked, [run], "one sandbox for the turn");
          assert.deepEqual(started, [run, run], "both commands in it");
          assert.deepEqual(removed, [run], "removed when the turn ended");
          assert.equal(existsSync(join(dir, "artifacts", run, "one.txt")), true, "in the chat's own folder");
          await post({ chatId, message: "again" });
          assert.equal(await settled(chatId), "done");
          assert.deepEqual(asked, [run, run], "the next turn, a new one on the same folder");
          assert.deepEqual(removed, [run, run]);
        } finally {
          await strut.close();
        }
      });
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a conversation's turn is given the jobs its earlier turns started, to mount read-only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "strut-runs-convo-"));
    // job/start, stood in: it makes the job's folder and says it started it.
    const jobStart = defineStep({ type: "job/start", input: z.any(), output: z.any(), async run() {
      mkdirSync(jobRoot(dir, "made-by-turn-1"), { recursive: true });
      return { job: "made-by-turn-1", runId: "r-job" };
    } });
    const asked: Array<{ run: string; reads?: string[] }> = [];
    const sandboxFor: SandboxFor = ({ run, reads }) => {
      asked.push({ run, ...(reads ? { reads } : {}) });
      return { start: startLocal, folders: [dir], sockets: dir, remove: async () => {} };
    };
    try {
      await withEnv({}, async () => {
        const strut = await createStrut({ workspace: new WorkspaceManager(dir), dataDir: dir, registry: await createRegistry([jobStart]), services: { sandboxFor }, serveUi: false, enableChat: false, scheduler: false, systemWorkflows: false, job: false, orchestrator: false, builder: false, autoResume: false });
        try {
          const yaml = "name: test-convo\ninput:\n  session: { type: string, required: false }\n  prompt: { type: string, required: false }\nparams:\n  wake: \"A job ended.\"\nsteps:\n  - id: start\n    type: job/start\n    config: {}\n";
          await strut.workspace.publishWorkflowByContent("test-convo", yaml);
          const turn = async () => {
            const res = await strut.app.request("/workflows/test-convo/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ input: { session: "conv-1", prompt: "hi" } }) });
            assert.equal(res.status, 202, await res.clone().text());
            const { runId } = (await res.json()) as { runId: string };
            // Ended, and on the conversation's record.
            for (let i = 0; i < 400; i++) {
              const list = (await (await strut.app.request("/conversations")).json()) as { conversations?: Array<{ id: string; status?: string; turns: number }> };
              const item = list.conversations?.find((c) => c.id === "conv-1");
              if (item?.status && asked.some((a) => a.run === runId)) return runId;
              await new Promise((r) => setTimeout(r, 25));
            }
            throw new Error(`turn ${runId} never ended`);
          };
          const first = await turn();
          const second = await turn();
          assert.equal(asked.find((a) => a.run === first)!.reads, undefined, "no job yet");
          assert.deepEqual(asked.find((a) => a.run === second)!.reads, ["made-by-turn-1"]);
        } finally {
          await strut.close();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const over of ["in this process", "behind its socket"]) it(`the launcher ${over} is the bag's rule: a run's exec asks Docker, and fails no_sandbox: when it isn't there, never a local spawn`, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "strut-runs-boot-")));
    const marker = join(dir, "spawned-locally");
    const at = join(dir, "l.sock");
    const noDocker = { DOCKER_HOST: `unix://${join(dir, "no-docker.sock")}` };
    const server = over === "in this process" ? undefined : await serveLauncher(createLauncher(launcherSettings(dir, noDocker)), at, dir);
    try {
      await withEnv({ STRUT_AGENT_LAUNCHER: server ? at : "docker", STRUT_API_KEY: "k", ...(server ? {} : noDocker) }, async () => {
        const strut = await boot(dir);
        try {
          assert.equal(typeof (strut.services as { sandboxFor?: unknown }).sandboxFor, "function");
          const res = await strut.run(flow("boot-exec", { input: z.any(), steps: [step("x", "exec", { cmd: "touch", args: [marker] })] }), {});
          assert.equal(res.status, "error");
          assert.match(res.error!.message, /^no_sandbox: .*no-docker\.sock/);
          assert.equal(existsSync(marker), false);
        } finally {
          await strut.close();
        }
      });
    } finally {
      server?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
