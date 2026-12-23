/**
 * The launcher's socket (plans/agent-containers.md §3), offline: both ends
 * over a real Unix socket, with a launcher whose "sandbox" starts its
 * programs as local children, and the real one on a Docker that isn't there
 * for what must be refused before Docker hears of it.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { connect, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { runProcess, startLocal, type ProgramRequest } from "../shell.js";
import { createLauncher, type DockerLauncher, type Sandbox } from "./launcher.js";
import { launcherSettings } from "./runs.js";
import type { SandboxRequest } from "./shape.js";
import { launcherAt, serveLauncher } from "./socket.js";

/** A launcher that records what it is asked. */
function fakeLauncher() {
  const asked: string[] = [];
  const open = (req: SandboxRequest): Sandbox => ({
    name: `strut-sandbox-${req.run}`,
    folders: ["/the/run"],
    start: (p) => {
      asked.push(`start ${req.run} ${p.cmd}`);
      return startLocal(p);
    },
    remove: async () => void asked.push(`remove ${req.run}`),
  });
  const launcher: DockerLauncher = {
    open(req) {
      asked.push(`open ${req.run}`);
      return open(req);
    },
    async sandbox(req) {
      asked.push(`sandbox ${JSON.stringify(req)}`);
      if (req.run === "broken") throw new Error("docker POST /containers/create: 404 no such image");
      return open(req);
    },
    async agents() {
      throw new Error("the fill failed");
    },
    async sweep() {
      return ["dead-1", "dead-2"];
    },
  };
  return { launcher, asked };
}

describe("the launcher's socket", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "strut-sock-")));
  const dataDir = join(dir, "data");
  const path = join(dir, "l.sock");
  const fake = fakeLauncher();
  let server: Server;
  const launcher = launcherAt(path, dataDir, 500);
  before(async () => {
    server = await serveLauncher(fake.launcher, path, dataDir);
  });
  after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const box = (run = "r1") => launcher.sandbox({ run });
  const sh = (script: string, more: Partial<ProgramRequest> = {}): ProgramRequest => ({ cmd: "/bin/sh", args: ["-c", script], cwd: dir, ...more });

  it("is root's alone", () => assert.equal(statSync(path).mode & 0o777, 0o600));

  it("makes a sandbox, starts a program in it with its input, variables, both outputs and exit code, and removes it", async () => {
    fake.asked.length = 0;
    const b = await launcher.sandbox({ run: "r1", job: "a/b", person: "pk:alice", reads: ["c"], copy: "strut-journey-x" });
    assert.deepEqual([b.name, b.folders], ["strut-sandbox-r1", ["/the/run"]]);
    const r = await runProcess({ cmd: "/bin/sh", args: ["-c", 'cat; echo "$V in $PWD"; echo no >&2; exit 3'], cwd: dir, env: { V: "é" }, stdin: "typed\n" }, b.start);
    assert.deepEqual([r.code, r.signal, r.stdout, r.stderr], [3, null, `typed\né in ${dir}\n`, "no\n"]);
    await b.remove();
    assert.deepEqual(fake.asked, ['sandbox {"run":"r1","job":"a/b","person":"pk:alice","reads":["c"],"copy":"strut-journey-x"}', "start r1 /bin/sh", "remove r1"]);
  });

  it("carries a stop to the program, one asked for before the connection too", async () => {
    const b = await box();
    const p = b.start(sh("echo up; sleep 300"));
    p.kill("SIGTERM");
    assert.deepEqual(await p.exit, { code: null, signal: "SIGTERM" });
    const q = b.start(sh("echo up; sleep 300"));
    await new Promise((r) => q.stdout.once("data", r));
    q.kill("SIGKILL");
    assert.deepEqual(await q.exit, { code: null, signal: "SIGKILL" });
  });

  it("says a program isn't there as a local start does", async () => {
    await assert.rejects(runProcess({ cmd: "no-such-program", cwd: dir }, (await box()).start), /^Error: command not found: no-such-program$/);
  });

  it("holds a program back while nobody reads it, and loses none of 32 MB", async () => {
    const p = (await box()).start({ cmd: process.execPath, args: ["-e", "const b=Buffer.alloc(1<<20,'x');let n=0;(function w(){while(n<32){n++;if(!process.stdout.write(b))return process.stdout.once('drain',w)}})()"], cwd: dir });
    await sleep(300); // nobody reads yet
    let bytes = 0;
    const hash = createHash("sha256");
    for await (const chunk of p.stdout) {
      bytes += (chunk as Buffer).length;
      hash.update(chunk as Buffer);
    }
    assert.deepEqual(await p.exit, { code: 0, signal: null });
    assert.equal(bytes, 32 << 20);
    assert.equal(hash.digest("hex"), createHash("sha256").update(Buffer.alloc(32 << 20, "x")).digest("hex"));
  });

  it("ends the program when its caller goes away", async () => {
    const socket = connect(path);
    socket.write(`${JSON.stringify({ op: "start", dataDir, req: { run: "r1" }, program: sh("echo $$; sleep 300") })}\n`);
    const said: Buffer = await new Promise((r) => socket.once("data", r));
    const pid = Number(said.subarray(8).toString());
    assert.ok(pid > 1);
    socket.destroy();
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 100 && alive(); i++) await sleep(50);
    assert.equal(alive(), false);
  });

  it("passes on why a sandbox, the agent programs or a sweep failed, and what a sweep removed", async () => {
    await assert.rejects(box("broken"), /^Error: docker POST \/containers\/create: 404 no such image$/);
    await assert.rejects(launcher.agents(), /^Error: the fill failed$/);
    assert.deepEqual(await launcher.sweep(), ["dead-1", "dead-2"]);
  });

  it("a launcher that restarted finds the sandbox by its run", async () => {
    const b = await box("before");
    server.close();
    server = await serveLauncher(fake.launcher, path, dataDir);
    fake.asked.length = 0;
    assert.equal((await runProcess(sh("echo still"), b.start)).stdout, "still\n");
    await b.remove();
    assert.deepEqual(fake.asked, ["open before", "start before /bin/sh", "open before", "remove before"]);
  });

  it("a launcher that isn't there is waited for, then named", async () => {
    const late = join(dir, "late.sock");
    await assert.rejects(launcherAt(late, dataDir, 300).sandbox({ run: "r" }), /the agent launcher at .*late\.sock does not answer \(ENOENT\): is its container running\?/);
    const asked = launcherAt(late, dataDir, 5000).sweep();
    await sleep(300);
    const second = await serveLauncher(fake.launcher, late, dataDir);
    assert.deepEqual(await asked, ["dead-1", "dead-2"]);
    second.close();
  });

  it("a launcher that goes away under a program fails that program", async () => {
    const at = join(dir, "gone.sock");
    const conns = new Set<{ destroy(): void }>();
    const third = await serveLauncher(fake.launcher, at, dataDir);
    third.on("connection", (c) => conns.add(c));
    const b = await launcherAt(at, dataDir, 300).sandbox({ run: "r" });
    const p = b.start(sh("echo up; sleep 300"));
    await new Promise((r) => p.stdout.once("data", r));
    for (const c of conns) c.destroy();
    await assert.rejects(p.exit, /the agent launcher went away while "\/bin\/sh" ran/);
    third.close();
  });
});

describe("what the launcher refuses, before Docker hears of it", () => {
  const dir = mkdtempSync(join(tmpdir(), "strut-sock-"));
  const dataDir = join(dir, "data");
  const path = join(dir, "l.sock");
  let server: Server;
  // Docker isn't there: a request that reached it would say so (ENOENT).
  before(async () => {
    server = await serveLauncher(createLauncher({ ...launcherSettings(dataDir, {}), socketPath: join(dir, "no-docker.sock") }), path, dataDir);
  });
  after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  /** What the launcher answers to one line, however it was written. */
  const say = (line: string) =>
    new Promise<string>((resolve) => {
      const socket = connect(path, () => socket.write(`${line}\n`));
      let text = "";
      socket.on("data", (d) => (text += d.toString()));
      socket.on("close", () => resolve(text));
    });
  const ask = (o: Record<string, unknown>) => say(JSON.stringify({ dataDir, ...o }));

  for (const [what, req, why] of [
    ["a run's name that leads elsewhere", { run: "../../etc" }, /is not a run's sandbox name/],
    ["a name with a query of its own", { run: "x?force=true" }, /is not a run's sandbox name/],
    ["another job by ..", { run: "r", job: ".." }, /sandbox refused: job folder \\"..\\" is not a job's name/],
    ["a read-only job by ..", { run: "r", reads: [".."] }, /sandbox refused: job folder/],
    ["a journey's copy that leads elsewhere", { run: "r", copy: ".." }, /sandbox refused: \\"..\\" is not a journey's copy/],
    ["a mount of the caller's own", { run: "r", mounts: ["/"] }, /not a request the launcher takes: .*mounts/],
    ["an image of the caller's own", { run: "r", image: "alpine" }, /not a request the launcher takes: .*image/],
    ["a request with no run", {}, /not a request the launcher takes/],
  ] as const) {
    it(`${what}, for a sandbox, a program and a removal`, async () => {
      for (const op of ["sandbox", "remove"]) assert.match(await ask({ op, req }), why, op);
      assert.match(await ask({ op: "start", req, program: { cmd: "id", args: [], cwd: "/" } }), why);
    });
  }

  it("a program outside the sandbox's folders, or with settings Docker has and a program hasn't", async () => {
    assert.match(await ask({ op: "start", req: { run: "r" }, program: { cmd: "id", args: [], cwd: "/etc" } }), /working directory \\"\/etc\\" is not inside a mounted folder/);
    assert.match(await ask({ op: "start", req: { run: "r" }, program: { cmd: "id", args: [], cwd: join(dataDir, "artifacts", "r"), Privileged: true } }), /not a request the launcher takes: .*Privileged/);
  });

  it("another data folder than its own", async () => {
    assert.match(await say(JSON.stringify({ op: "sweep", dataDir: "/elsewhere" })), /strut's data folder is \/elsewhere and the launcher's is .*: both containers need the same volume at the same path/);
  });

  it("anything else: another request, a body for Docker, no JSON", async () => {
    assert.match(await ask({ op: "exec", container: "neo4j" }), /not a request the launcher takes/);
    assert.match(await ask({ op: "sandbox", req: { run: "r" }, body: { HostConfig: { Privileged: true } } }), /not a request the launcher takes: .*body/);
    assert.match(await say("GET /containers/json HTTP/1.1"), /"error"/);
  });
});
