/**
 * LIVE launcher test: real sandboxes on the Docker this machine runs, over
 * its API socket. Skipped unless STRUT_TEST_DOCKER=1:
 *
 *   npm run test:docker
 *
 * The socket is DOCKER_HOST's when that is `unix://…`, else
 * /var/run/docker.sock. It uses strut's image when one is local
 * (ghcr.io/stakwork/strut:*), otherwise node:22-bookworm-slim (pulled when
 * missing), and says which. Everything it makes is removed at the end: the
 * sandboxes, their volumes, a temporary folder.
 *
 * With STRUT_TEST_AGENTS=1 too, it fills a volume with strut's real agent
 * programs (about 1 GB from npm) and has each answer ACP's `initialize` in a
 * sandbox.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "../shell.js";
import { docker, DockerError } from "./docker.js";
import { AGENT_PINS, agentsManifest, sandboxCommand } from "./agents.js";
import { createLauncher, type Sandbox } from "./launcher.js";
import { agentsVolumeName, homeVolume, throwawayHome, type LauncherSettings } from "./shape.js";

const live = process.env["STRUT_TEST_DOCKER"] === "1";
const host = process.env["DOCKER_HOST"];
const socketPath = host?.startsWith("unix://") ? host.slice("unix://".length) : "/var/run/docker.sock";
const api = docker(socketPath);
const tag = randomBytes(3).toString("hex");
const run = (n: number) => `test${tag}-${n}`;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

async function pickImage(): Promise<string> {
  const images = await api.call<{ RepoTags: string[] | null }[]>("GET", "/images/json");
  const tags = images.flatMap((i) => i.RepoTags ?? []);
  const strut = tags.find((t) => t === "ghcr.io/stakwork/strut:stable") ?? tags.find((t) => t.startsWith("ghcr.io/stakwork/strut:"));
  if (strut) return strut;
  const fallback = "node:22-bookworm-slim";
  if (!tags.includes(fallback)) await api.call("POST", "/images/create?fromImage=node&tag=22-bookworm-slim");
  return fallback;
}

/** One root container of `image`, run to its end: for setting up a volume. */
async function runOnce(image: string, cmd: string[], mounts: unknown[]): Promise<void> {
  const { Id } = await api.call<{ Id: string }>("POST", "/containers/create", {
    Image: image,
    User: "0:0",
    Entrypoint: cmd,
    HostConfig: { NetworkMode: "none", Mounts: mounts },
  });
  try {
    await api.call("POST", `/containers/${Id}/start`);
    const { StatusCode } = await api.call<{ StatusCode: number }>("POST", `/containers/${Id}/wait`);
    assert.equal(StatusCode, 0, `${cmd.join(" ")} failed`);
  } finally {
    await api.call("DELETE", `/containers/${Id}?force=true`).catch(() => {});
  }
}

async function gone(path: string): Promise<boolean> {
  try {
    await api.call("GET", path);
    return false;
  } catch (e) {
    if (e instanceof DockerError && e.status === 404) return true;
    throw e;
  }
}

describe("agent launcher live (STRUT_TEST_DOCKER=1)", { skip: live ? false : "STRUT_TEST_DOCKER not set" }, () => {
  let root: string;
  let settings: LauncherSettings;
  const person = `test-person-${tag}`;
  const job = `test-${tag}/review`;
  const jobFolder = () => join(settings.dataDir, "jobs", encodeURIComponent(job));
  const runFolder = (r: string) => join(settings.dataDir, "artifacts", r);
  const volumes = new Set<string>();
  const boxes = new Set<Sandbox>();

  const sandbox = async (n: number, extra: { person?: string; job?: string } = {}, s = settings) => {
    // The owner hand-off to the sandbox's user is a later change; a folder
    // anyone may write stands in for it here.
    await mkdir(join(s.dataDir, "artifacts", run(n)), { recursive: true });
    await chmod(join(s.dataDir, "artifacts", run(n)), 0o777);
    const box = await createLauncher(s).sandbox({ run: run(n), ...extra });
    boxes.add(box);
    return box;
  };
  const remove = async (box: Sandbox) => {
    await box.remove();
    boxes.delete(box);
  };
  const sh = (box: Sandbox, line: string, cwd: string, more: { stdin?: string; timeoutMs?: number } = {}) =>
    runProcess({ cmd: "sh", args: ["-c", line], cwd, ...more }, box.start);

  before(async () => {
    const image = await pickImage();
    console.log(`[launcher live] image: ${image}, socket: ${socketPath}`);
    root = await mkdtemp(join(tmpdir(), "strut-launcher-"));
    settings = {
      socketPath,
      image,
      network: "bridge",
      limits: { pids: 256, memory: 512 * 1024 * 1024, cpus: 1 },
      dataDir: join(root, "data"),
      stepsDir: join(root, "workspace", "steps", "custom"),
      agentsVolume: `strut-test-agents-${tag}`,
    };
    volumes.add(agentsVolumeName(settings)).add(homeVolume(person));
    await mkdir(settings.stepsDir, { recursive: true });
    await mkdir(jobFolder(), { recursive: true });
    await chmod(jobFolder(), 0o777);
    await mkdir(join(root, "outside"));
    await writeFile(join(root, "outside", "secret.txt"), "not for the sandbox\n");
  });

  after(async () => {
    for (const box of boxes) await box.remove().catch(() => {});
    for (const v of volumes) await api.call("DELETE", `/volumes/${v}`).catch(() => {});
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("runs a program: its output, its exit code and its stdin, as the sandbox's user", async () => {
    const box = await sandbox(1, { person, job });
    const r = await sh(box, 'read line; echo "got $line"; echo "$PWD $(id -u):$(id -g) $HOME"; exit 3', runFolder(run(1)), { stdin: "hello\n" });
    assert.equal(r.code, 3);
    assert.equal(r.stdout, `got hello\n${runFolder(run(1))} 1000:1000 /home/agent\n`);
    assert.equal(r.stderr, "");
    const info = await api.call<{ HostConfig: Record<string, unknown>; Mounts: unknown[] }>("GET", `/containers/${box.name}/json`);
    assert.equal(info.HostConfig["Privileged"], false);
    assert.deepEqual(info.HostConfig["CapDrop"], ["ALL"]);
    assert.equal(info.Mounts.length, 6); // run, sockets, job, steps, home, agents
    await remove(box);
  });

  it("keeps stderr apart from stdout", async () => {
    const box = await sandbox(2);
    const r = await sh(box, "echo out; echo err >&2; echo out2; echo err2 >&2", runFolder(run(2)));
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "out\nout2\n");
    assert.equal(r.stderr, "err\nerr2\n");
    const missing = await runProcess({ cmd: "no-such-program", cwd: runFolder(run(2)) }, box.start).catch((e: Error) => e);
    assert.match(String(missing), /command not found: no-such-program/);
    await remove(box);
  });

  it("stops a hung program, and what it started", async () => {
    const box = await sandbox(3);
    const cwd = runFolder(run(3));
    const r = await sh(box, "sleep 61 & sleep 62; echo never", cwd, { timeoutMs: 1500 });
    assert.equal(r.timedOut, true);
    assert.equal(r.code, null);
    assert.equal(r.signal, "SIGKILL");
    assert.equal(r.stdout, "");

    const p = box.start({ cmd: "sleep", args: ["63"], cwd });
    setTimeout(() => p.kill("SIGTERM"), 300);
    assert.deepEqual(await p.exit, { code: null, signal: "SIGTERM" });

    await new Promise((resolve) => setTimeout(resolve, 300)); // the KILL is sent, not awaited
    const ps = await sh(box, 'for f in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$f"; echo; done', cwd);
    assert.doesNotMatch(ps.stdout, /sleep 6[123]/);
    await remove(box);
  });

  it("a file written in a mounted folder is on the host, owned by user 1000", async () => {
    const box = await sandbox(4, { job });
    const r = await sh(box, "echo hi > made.txt && stat -c %u:%g made.txt", jobFolder());
    assert.equal(r.stdout, "1000:1000\n");
    assert.equal(await readFile(join(jobFolder(), "made.txt"), "utf8"), "hi\n");
    const owner = (await stat(join(jobFolder(), "made.txt"))).uid;
    if (process.platform === "linux") assert.equal(owner, 1000);
    else console.log(`[launcher live] on ${process.platform} the host shows made.txt as uid ${owner}: Docker Desktop maps a bind mount's owners to the host's user`);
    await remove(box);
  });

  it("can't read a path outside its mounts", async () => {
    const box = await sandbox(5, { job });
    const r = await sh(box, `cat ${join(root, "outside", "secret.txt")}`, runFolder(run(5)));
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /No such file/);
    const sock = await sh(box, "ls /var/run/docker.sock", runFolder(run(5)));
    assert.notEqual(sock.code, 0);
    assert.throws(() => box.start({ cmd: "true", args: [], cwd: join(root, "outside") }), /not inside a mounted folder/);
    await remove(box);
  });

  it("a person's home is handed to the sandbox's user and kept; a run with no person gets one removed with it", async () => {
    const a = await sandbox(6, { person });
    const r = await sh(a, "touch ~/kept && stat -c %u /home/agent", runFolder(run(6)));
    assert.equal(r.stdout, "1000\n");
    await remove(a);
    const b = await sandbox(7, { person });
    assert.equal((await sh(b, "ls ~/kept", runFolder(run(7)))).code, 0);
    await remove(b);
    assert.equal(await gone(`/volumes/${homeVolume(person)}`), false);

    const c = await sandbox(8);
    const w = await sh(c, "touch ~/x && stat -c %u /home/agent && ls ~/kept", runFolder(run(8)));
    assert.equal(w.stdout, "1000\n"); // writable, and not the person's
    assert.notEqual(w.code, 0);
    await remove(c);
    assert.equal(await gone(`/volumes/${throwawayHome(run(8))}`), true);
  });

  it("leaves nothing behind after remove", async () => {
    const box = await sandbox(9, { job });
    const p = box.start({ cmd: "sleep", args: ["64"], cwd: runFolder(run(9)) });
    p.stdout.resume();
    p.stderr.resume();
    await new Promise((resolve) => setTimeout(resolve, 500)); // started
    await remove(box);
    assert.deepEqual(await p.exit, { code: null, signal: "SIGKILL" }); // ended with its sandbox
    assert.equal(await gone(`/containers/${box.name}/json`), true);
    assert.equal(await gone(`/volumes/${throwawayHome(run(9))}`), true);
    await assert.rejects(stat(join(settings.dataDir, "sandboxes", run(9))), { code: "ENOENT" });
    const left = await api.call<unknown[]>("GET", `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ label: [`strut.sandbox=${run(9)}`] }))}`);
    assert.deepEqual(left, []);
    await box.remove(); // a second remove is a no-op
  });

  it("mounts strut's folders from a named volume, by subpath", async () => {
    const data = `strut-test-data-${tag}`;
    volumes.add(data);
    const at = join(root, "volume"); // where strut would have the volume mounted
    const s: LauncherSettings = { ...settings, dataDir: at, stepsDir: `${at}/steps/custom`, dataVolume: { name: data, at } };
    const enc = encodeURIComponent(job);
    await api.call("POST", "/volumes/create", { Name: data });
    await runOnce(settings.image, ["sh", "-c", `mkdir -p /v/artifacts/${run(10)} /v/sandboxes/${run(10)} /v/jobs/${enc} /v/steps/custom && chown 1000:1000 /v/jobs/${enc}`], [
      { Type: "volume", Source: data, Target: "/v" },
    ]);
    const box = await sandbox(10, { job }, s);
    const r = await sh(box, "echo sub > f.txt && cat f.txt", `${at}/jobs/${enc}`);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "sub\n");
    await remove(box);
    await runOnce(settings.image, ["sh", "-c", `test "$(cat /v/jobs/${enc}/f.txt)" = sub`], [{ Type: "volume", Source: data, Target: "/v" }]);
  });

  it("timings", async () => {
    const make: number[] = [];
    const first: number[] = [];
    const next: number[] = [];
    const drop: number[] = [];
    for (let i = 0; i < 5; i++) {
      let t = performance.now();
      const box = await sandbox(20 + i, { person, job });
      make.push(performance.now() - t);
      t = performance.now();
      assert.equal((await runProcess({ cmd: "true", cwd: runFolder(run(20 + i)) }, box.start)).code, 0);
      first.push(performance.now() - t);
      t = performance.now();
      assert.equal((await runProcess({ cmd: "true", cwd: runFolder(run(20 + i)) }, box.start)).code, 0);
      next.push(performance.now() - t);
      t = performance.now();
      await remove(box);
      drop.push(performance.now() - t);
    }
    const ms = (xs: number[]) => `${Math.round(median(xs))} ms (${xs.map(Math.round).join(", ")})`;
    console.log(`[launcher live] medians of 5: make a sandbox ${ms(make)}; first program ${ms(first)}; next program ${ms(next)}; remove ${ms(drop)}`);
  });

  it("the agent programs: a set's volume filled once, as the sandbox's user, read-only in a sandbox; the sweep takes an older set's", async () => {
    // One small package with a program stands in for the agents.
    const s: LauncherSettings = { ...settings, agents: agentsManifest({ t: { package: "is-docker", version: "3.0.0", bin: "is-docker", args: [] } }) };
    const volume = agentsVolumeName(s);
    volumes.add(volume);
    let t = performance.now();
    await createLauncher(s).agents();
    const fill = performance.now() - t;
    t = performance.now();
    await createLauncher(s).agents(); // another process: the volume says it is filled
    const again = performance.now() - t;

    const box = await sandbox(20, {}, s);
    const r = await sh(box, "/opt/agents/node_modules/.bin/is-docker && echo inside; stat -c %u /opt/agents/node_modules; touch /opt/agents/x 2>/dev/null && echo wrote || echo read-only", runFolder(run(20)));
    assert.equal(r.stdout, "inside\n1000\nread-only\n", r.stderr);
    await remove(box);

    const older = `${s.agentsVolume}-000000000000`;
    volumes.add(older);
    await api.call("POST", "/volumes/create", { Name: older });
    await createLauncher(s).sweep();
    assert.ok(await gone(`/volumes/${older}`), "no container uses it");
    assert.equal(await gone(`/volumes/${volume}`), false, "this set's stays");
    console.log(`[launcher live] agent programs: a fill of one package ${Math.round(fill)} ms; the next process's look ${Math.round(again)} ms`);
  });

  it("strut's agents: each answers ACP's initialize from the volume in a sandbox, and takes an HTTP MCP server", { skip: process.env["STRUT_TEST_AGENTS"] === "1" ? false : "STRUT_TEST_AGENTS not set (about 1 GB from npm)" }, async () => {
    const s: LauncherSettings = { ...settings, limits: { ...settings.limits, memory: 2 * 1024 ** 3 } };
    volumes.add(agentsVolumeName(s));
    let t = performance.now();
    await createLauncher(s).agents();
    console.log(`[launcher live] strut's agent programs filled in ${Math.round((performance.now() - t) / 1000)} s`);
    const box = await sandbox(21, { person }, s);
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "strut", version: "1" } } });
    for (const [name, pin] of Object.entries(AGENT_PINS)) {
      const [cmd, ...args] = sandboxCommand(pin);
      t = performance.now();
      const p = box.start({ cmd: cmd!, args, cwd: runFolder(run(21)), stdin: true });
      p.stdin!.write(`${init}\n`);
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      const answer = await new Promise<any>((resolve, reject) => {
        let buf = "";
        p.stdout.on("data", (d) => {
          buf += d;
          for (const line of buf.split("\n").slice(0, -1)) {
            try {
              const m = JSON.parse(line);
              if (m.id === 1) return resolve(m);
            } catch {
              /* a log line */
            }
          }
        });
        p.exit.then(() => reject(new Error(`${name} exited before answering: ${err.slice(-500)}`)), reject);
        setTimeout(() => reject(new Error(`${name} did not answer in 90 s: ${err.slice(-500)}`)), 90_000).unref();
      });
      p.kill("SIGKILL");
      assert.equal(answer.result?.protocolVersion, 1, `${name}: ${JSON.stringify(answer)}`);
      assert.equal(answer.result.agentCapabilities?.mcpCapabilities?.http, true, `${name} takes an HTTP MCP server`);
      console.log(`[launcher live] ${name} ${pin.version}: initialize answered in ${Math.round(performance.now() - t)} ms`);
    }
    await remove(box);
  });
});
