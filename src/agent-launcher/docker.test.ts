/**
 * The launcher's requests, offline: the frame splitter on canned frames, and
 * the client against a fake Docker on a temporary Unix socket that records
 * every request and answers as Docker does. The live suite
 * (launcher.live.test.ts) runs the same paths against a real Docker.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { closed } from "../shell.js";
import { demux, docker, frame } from "./docker.js";
import { createLauncher, startIn } from "./launcher.js";
import { AGENTS_MANIFEST } from "./agents.js";
import { agentsVolumeName, homeVolume, sandboxCreate, type LauncherSettings } from "./shape.js";

describe("demux: Docker's stdout and stderr on one stream", () => {
  const frames = Buffer.concat([frame(1, "out one\n"), frame(2, "err one\n"), frame(1, ""), frame(1, "out two"), frame(3, "oci error")]);
  const split = (chunks: Buffer[]) => {
    const got: [number, string][] = [];
    const feed = demux((s, d) => got.push([s, d.toString()]));
    for (const c of chunks) feed(c);
    return got;
  };
  const want: [number, string][] = [
    [1, "out one\n"],
    [2, "err one\n"],
    [1, ""],
    [1, "out two"],
    [3, "oci error"],
  ];

  it("splits whole frames", () => assert.deepEqual(split([frames]), want));
  it("splits frames cut anywhere, a byte at a time included", () => {
    assert.deepEqual(split([...frames].map((b) => Buffer.from([b]))), want);
    for (let cut = 1; cut < frames.length; cut++) assert.deepEqual(split([frames.subarray(0, cut), frames.subarray(cut)]), want);
  });
  it("holds a partial frame until the rest arrives", () => {
    assert.deepEqual(split([frames.subarray(0, 12)]), []);
  });
});

// ── a fake Docker ──────────────────────────────────────────────────────────

interface Call {
  method: string;
  url: string;
  body: any;
}
type Reply = [status: number, json?: unknown];
/** Plays one `exec/start`: writes frames, reads stdin. */
type Session = (socket: Duplex, stdin: Promise<string>) => Promise<void>;

let server: Server;
let socketPath: string;
let dir: string;
let calls: Call[];
let reply: (c: Call) => Reply | undefined;
let sessions: Record<string, Session>;
let execs: number;

const readAll = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
  });

/** Docker's answers for the requests the launcher sends, unless the test's
 *  `reply` says otherwise. */
function standard(c: Call): Reply {
  const path = c.url.replace(/^\/v1\.45/, "");
  if (c.method === "GET" && path.startsWith("/volumes/")) return [404, { message: "get x: no such volume" }];
  if (c.method === "POST" && path === "/volumes/create") return [201, { Name: c.body.Name }];
  if (c.method === "POST" && path === "/containers/create") return [201, { Id: "chown-1" }];
  if (c.method === "POST" && path.startsWith("/containers/create?name=")) return [201, { Id: "sandbox-1" }];
  if (c.method === "POST" && /^\/containers\/[^/]+\/start$/.test(path)) return [204];
  if (c.method === "POST" && /^\/containers\/[^/]+\/wait$/.test(path)) return [200, { StatusCode: 0 }];
  if (c.method === "DELETE") return [204];
  if (c.method === "POST" && /^\/containers\/[^/]+\/exec$/.test(path)) return [201, { Id: `exec-${execs++}` }];
  if (c.method === "POST" && /^\/exec\/[^/]+\/start$/.test(path)) return [200]; // a detached start
  if (c.method === "GET" && /^\/exec\/[^/]+\/json$/.test(path)) return [200, { Running: false, ExitCode: 0 }];
  return [500, { message: `the fake has no answer for ${c.method} ${c.url}` }];
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "fake-docker-"));
  socketPath = join(dir, "docker.sock");
  server = createServer(async (req, res) => {
    const text = await readAll(req);
    const c: Call = { method: req.method!, url: req.url!, body: text ? JSON.parse(text) : undefined };
    calls.push(c);
    const [status, json] = reply(c) ?? standard(c);
    res.writeHead(status, json === undefined ? {} : { "Content-Type": "application/json" });
    res.end(json === undefined ? "" : JSON.stringify(json));
  });
  // `exec/start` hands the connection over, as Docker does: its JSON body
  // first, then `101`, then frames out and raw stdin in. The body comes in
  // `head` on Node 24 and through `req` on Node 26; what follows it, on the
  // socket.
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const length = Number(req.headers["content-length"] ?? 0);
    let buf = head;
    let stdinText = "";
    let resolveStdin!: (s: string) => void;
    const stdin = new Promise<string>((r) => (resolveStdin = r));
    let started = false;
    const onData = (d: Buffer) => {
      if (started) return void (stdinText += d.toString());
      buf = Buffer.concat([buf, d]);
      if (buf.length < length) return;
      started = true;
      const c: Call = { method: req.method!, url: req.url!, body: JSON.parse(buf.subarray(0, length).toString()) };
      calls.push(c);
      stdinText += buf.subarray(length).toString();
      socket.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
      const id = c.url.split("/")[3]!;
      (sessions[id] ?? (async (s) => s.end()))(socket, stdin).catch(() => socket.destroy());
    };
    req.on("data", onData);
    socket.on("data", onData);
    socket.on("end", () => resolveStdin(stdinText)); // the client's half-close: stdin's end
    onData(Buffer.alloc(0));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
  calls = [];
  reply = () => undefined;
  sessions = {};
  execs = 0;
});

const lines = () => calls.map((c) => `${c.method} ${c.url}`);

describe("starting a program (startIn) against a fake Docker", () => {
  const folders = ["/data/artifacts/1", "/data/jobs/abc"];

  it("execs the program under the wrapper, splits its output, carries stdin, and reads the exit code", async () => {
    sessions["exec-0"] = async (socket, stdin) => {
      const first = Buffer.concat([frame(1, "4242\nout:"), frame(2, "err!")]);
      socket.write(first.subarray(0, 5)); // the group's line, cut mid-frame
      socket.write(first.subarray(5));
      socket.write(frame(1, (await stdin).toUpperCase()));
      socket.end();
    };
    reply = (c) => (c.method === "GET" && c.url === "/v1.45/exec/exec-0/json" ? [200, { Running: false, ExitCode: 3 }] : undefined);

    const p = startIn(docker(socketPath), "strut-sandbox-1", folders)({
      cmd: "cat",
      args: ["-"],
      cwd: "/data/jobs/abc",
      env: { GREETING: "hi there" },
      stdin: true,
    });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.stdin!.end("hello");
    assert.deepEqual(await closed(p), { code: 3, signal: null });
    assert.equal(out, "out:HELLO");
    assert.equal(err, "err!");
    assert.equal(p.leftRunning(), false);

    assert.deepEqual(lines(), [
      "POST /v1.45/containers/strut-sandbox-1/exec",
      "POST /v1.45/exec/exec-0/start",
      "GET /v1.45/exec/exec-0/json",
    ]);
    const exec = calls[0]!.body;
    assert.deepEqual({ ...exec, Cmd: exec.Cmd.slice(3) }, {
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      WorkingDir: "/data/jobs/abc",
      Env: ["GREETING=hi there"],
      Cmd: ["sh", "cat", "-"],
    });
    assert.deepEqual(exec.Cmd.slice(0, 2), ["/bin/sh", "-c"]);
    assert.match(exec.Cmd[2], /echo \$\$; exec "\$@"$/);
    assert.deepEqual(calls[1]!.body, { Detach: false, Tty: false });
  });

  it("stops the program's process group, and reads 128 + N as the signal it sent", async () => {
    let stop!: () => void;
    const stopped = new Promise<void>((r) => (stop = r));
    sessions["exec-0"] = async (socket) => {
      socket.write(frame(1, "77\n"));
      await stopped;
      socket.end();
    };
    reply = (c) => {
      if (c.method === "POST" && c.url === "/v1.45/exec/exec-1/start") stop();
      if (c.method === "GET" && c.url === "/v1.45/exec/exec-0/json") return [200, { Running: false, ExitCode: 143 }];
      return undefined;
    };
    const p = startIn(docker(socketPath), "strut-sandbox-1", folders)({ cmd: "sleep", args: ["99"], cwd: "/data/artifacts/1" });
    assert.equal(p.stdin, null);
    p.stdout.resume();
    p.stderr.resume();
    p.kill("SIGTERM"); // before the group is known: sent once it is
    assert.deepEqual(await p.exit, { code: null, signal: "SIGTERM" });

    const kill = calls.find((c) => c.url === "/v1.45/containers/strut-sandbox-1/exec" && c.body.Cmd.includes("TERM"))!;
    assert.deepEqual(kill.body.Cmd, ["/bin/sh", "-c", 'kill -s "$1" -- "-$2" 2>/dev/null', "sh", "TERM", "77"]);
    assert.deepEqual(calls.find((c) => c.url === "/v1.45/exec/exec-1/start")!.body, { Detach: true });
    assert.equal(calls[0]!.body.AttachStdin, false);
  });

  it("reads a program whose sandbox was removed under it as killed", async () => {
    sessions["exec-0"] = async (socket) => {
      socket.write(frame(1, "9\n"));
      socket.destroy();
    };
    reply = (c) => (c.method === "GET" ? [404, { message: "No such exec instance" }] : undefined);
    const p = startIn(docker(socketPath), "strut-sandbox-1", folders, () => true)({ cmd: "sleep", args: ["99"], cwd: "/data/artifacts/1" });
    p.stdout.resume();
    p.stderr.resume();
    assert.deepEqual(await p.exit, { code: null, signal: "SIGKILL" });
  });

  it("reads 137 as killed only while its sandbox is being removed", async () => {
    for (const removing of [true, false]) {
      execs = 0;
      sessions["exec-0"] = async (socket) => {
        socket.write(frame(1, "9\n"));
        socket.end();
      };
      reply = (c) => (c.method === "GET" ? [200, { Running: false, ExitCode: 137 }] : undefined);
      const p = startIn(docker(socketPath), "strut-sandbox-1", folders, () => removing)({ cmd: "sleep", args: ["99"], cwd: "/data/artifacts/1" });
      p.stdout.resume();
      p.stderr.resume();
      assert.deepEqual(await p.exit, removing ? { code: null, signal: "SIGKILL" } : { code: 137, signal: null });
    }
  });

  it("rejects the exit of a program that never started, as a local ENOENT", async () => {
    sessions["exec-0"] = async (socket) => {
      socket.write(frame(2, "command not found: nope\n"));
      socket.end();
    };
    reply = (c) => (c.method === "GET" ? [200, { Running: false, ExitCode: 127 }] : undefined);
    const p = startIn(docker(socketPath), "strut-sandbox-1", folders)({ cmd: "nope", args: [], cwd: "/data/artifacts/1" });
    p.stdout.resume();
    p.stderr.resume();
    await assert.rejects(p.exit, (e: NodeJS.ErrnoException) => e.code === "ENOENT" && /command not found: nope/.test(e.message));
  });

  it("refuses a working directory outside the mounts before asking Docker", () => {
    assert.throws(() => startIn(docker(socketPath), "strut-sandbox-1", folders)({ cmd: "ls", args: [], cwd: "/data" }), /not inside a mounted folder/);
    assert.deepEqual(calls, []);
  });
});

describe("making and removing a sandbox (createLauncher) against a fake Docker", () => {
  const settings = (): LauncherSettings => ({
    socketPath,
    image: "ghcr.io/stakwork/strut:stable",
    network: "strut-agents",
    limits: { pids: 512, memory: 2 * 1024 ** 3, cpus: 2 },
    dataDir: join(dir, "data"),
    stepsDir: join(dir, "data", "steps"),
    agentsVolume: "strut-agents",
  });

  it("makes a person's home once, hands it to the sandbox's user, then creates and starts the sandbox", async () => {
    const s = settings();
    const home = homeVolume("pk:alice");
    const box = await createLauncher(s).sandbox({ run: "1", job: "abc", person: "pk:alice" });
    assert.deepEqual(lines(), [
      `GET /v1.45/volumes/${home}`,
      "POST /v1.45/volumes/create",
      "POST /v1.45/containers/create",
      "POST /v1.45/containers/chown-1/start",
      "POST /v1.45/containers/chown-1/wait",
      "DELETE /v1.45/containers/chown-1?force=true",
      "POST /v1.45/containers/create?name=strut-sandbox-1",
      "POST /v1.45/containers/strut-sandbox-1/start",
    ]);
    assert.deepEqual(calls[1]!.body, { Name: home, Labels: { "strut.home": "1" } });
    assert.deepEqual(calls[2]!.body, {
      Image: s.image,
      User: "0:0",
      Entrypoint: ["chown", "1000:1000", "/home/agent"],
      Labels: { "strut.sandbox": "hand-over" },
      HostConfig: {
        NetworkMode: "none",
        CapDrop: ["ALL"],
        CapAdd: ["CHOWN"],
        Mounts: [{ Type: "volume", Source: home, Target: "/home/agent", VolumeOptions: { NoCopy: true } }],
      },
    });
    assert.deepEqual(calls[6]!.body, sandboxCreate({ run: "1", job: "abc", person: "pk:alice" }, s).body);
    assert.equal(box.name, "strut-sandbox-1");
    assert.ok((await stat(join(s.dataDir, "sandboxes", "1"))).isDirectory());

    // The person's next sandbox finds the home and leaves it as it is.
    calls = [];
    reply = (c) => (c.method === "GET" && c.url.startsWith("/v1.45/volumes/") ? [200, { Name: home }] : undefined);
    const next = await createLauncher(s).sandbox({ run: "2", person: "pk:alice" });
    assert.deepEqual(lines(), [`GET /v1.45/volumes/${home}`, "POST /v1.45/containers/create?name=strut-sandbox-2", "POST /v1.45/containers/strut-sandbox-2/start"]);

    calls = [];
    await box.remove();
    await next.remove();
    assert.deepEqual(lines(), ["DELETE /v1.45/containers/strut-sandbox-1?force=true", "DELETE /v1.45/containers/strut-sandbox-2?force=true"]);
    await assert.rejects(stat(join(s.dataDir, "sandboxes", "1")), { code: "ENOENT" });
  });

  it("gives a run with no person its own home, and removes it with the sandbox", async () => {
    const box = await createLauncher(settings()).sandbox({ run: "3" });
    assert.deepEqual(lines().slice(0, 2), ["POST /v1.45/volumes/create", "POST /v1.45/containers/create"]);
    assert.deepEqual(calls[0]!.body, { Name: "strut-sandbox-3-home", Labels: { "strut.sandbox": "3" } });
    calls = [];
    await box.remove();
    assert.deepEqual(lines(), ["DELETE /v1.45/containers/strut-sandbox-3?force=true", "DELETE /v1.45/volumes/strut-sandbox-3-home"]);
  });

  it("waits out Docker's own removal, and takes a sandbox already gone as removed", async () => {
    const box = await createLauncher(settings()).sandbox({ run: "4", person: "pk:alice" });
    calls = [];
    let looks = 0;
    reply = (c) => {
      if (c.method === "DELETE") return [409, { message: "removal of container strut-sandbox-4 is already in progress" }];
      if (c.method === "GET") return ++looks < 3 ? [200, {}] : [404, { message: "No such container" }];
      return undefined;
    };
    await box.remove();
    assert.deepEqual(lines(), [
      "DELETE /v1.45/containers/strut-sandbox-4?force=true",
      "GET /v1.45/containers/strut-sandbox-4/json",
      "GET /v1.45/containers/strut-sandbox-4/json",
      "GET /v1.45/containers/strut-sandbox-4/json",
    ]);
    reply = (c) => (c.method === "DELETE" ? [404, { message: "No such container" }] : undefined);
    await box.remove();
  });

  it("removes a person's home whose hand-off failed, so the next sandbox hands it over again", async () => {
    const home = homeVolume("pk:carol");
    reply = (c) => (c.url === "/v1.45/containers/chown-1/wait" ? [200, { StatusCode: 1 }] : undefined);
    await assert.rejects(createLauncher(settings()).sandbox({ run: "7", person: "pk:carol" }), /handing volume .* failed \(exit 1\)/);
    assert.ok(lines().includes(`DELETE /v1.45/volumes/${home}`));
    assert.ok(!lines().some((l) => l.startsWith("POST /v1.45/containers/create?name=")));
  });

  describe("on a box with network walls", () => {
    const walled = () => ({ ...settings(), strut: { host: "strut", port: 3000 } });
    const at = (c: Call): Reply | undefined => (c.url === "/v1.45/containers/strut-sandbox-8/json" ? [200, { NetworkSettings: { Networks: { "strut-agents": { IPAddress: "172.20.0.4", IPPrefixLen: 16 } } } }] : undefined);

    it("sets them once the sandbox has started, as its root, before it is anyone's", async () => {
      reply = at;
      await createLauncher(walled()).sandbox({ run: "8" });
      assert.deepEqual(lines().slice(-5), ["POST /v1.45/containers/strut-sandbox-8/start", "GET /v1.45/containers/strut-sandbox-8/json", "POST /v1.45/containers/strut-sandbox-8/exec", "POST /v1.45/exec/exec-0/start", "GET /v1.45/exec/exec-0/json"]);
      const { body } = calls.at(-3)!;
      assert.deepEqual([body.User, body.Privileged], ["0:0", true]);
      assert.match(body.Cmd[4], /ip daddr strut tcp dport 3000 accept\n\s+ip daddr 172\.20\.0\.4\/16 reject/);
    });

    it("no sandbox without them: one whose walls don't set is removed, with what nft said", async () => {
      sessions["exec-0"] = async (s) => void s.end(frame(2, "nft: Operation not supported"));
      reply = (c) => at(c) ?? (c.url === "/v1.45/exec/exec-0/json" ? [200, { Running: false, ExitCode: 1 }] : undefined);
      await assert.rejects(createLauncher(walled()).sandbox({ run: "8" }), /network walls could not be set \(exit 1\): nft: Operation not supported/);
      assert.ok(lines().includes("DELETE /v1.45/containers/strut-sandbox-8?force=true"));
    });
  });

  it("refuses a sandbox the shape check refuses, before any request", async () => {
    await assert.rejects(createLauncher(settings()).sandbox({ run: "5", job: ".." }), /sandbox refused: job folder "\.\." is not a job's name/);
    await assert.rejects(createLauncher(settings()).sandbox({ run: "../5" }), /sandbox refused: "strut-sandbox-..\/5" is not a run.s sandbox name/);
    assert.deepEqual(calls, []);
  });

  it("cleans up what it made when Docker refuses the sandbox", async () => {
    reply = (c) => (c.url.startsWith("/v1.45/containers/create?name=") ? [404, { message: "No such image: ghcr.io/stakwork/strut:stable" }] : undefined);
    await assert.rejects(createLauncher(settings()).sandbox({ run: "6" }), /docker POST \/containers\/create\?name=strut-sandbox-6: 404 No such image/);
    assert.deepEqual(lines().slice(-2), ["DELETE /v1.45/containers/strut-sandbox-6?force=true", "DELETE /v1.45/volumes/strut-sandbox-6-home"]);
    await assert.rejects(stat(join(dir, "data", "sandboxes", "6")), { code: "ENOENT" });
  });
});

describe("the agent programs (launcher.agents, the sweep) against a fake Docker", () => {
  const settings = (): LauncherSettings => ({
    socketPath,
    image: "ghcr.io/stakwork/strut:stable",
    network: "strut-agents",
    limits: { pids: 512, memory: 2 * 1024 ** 3, cpus: 2 },
    dataDir: join(dir, "data"),
    stepsDir: join(dir, "data", "steps"),
    agentsVolume: "strut-agents",
  });

  it("makes the set's volume, hands it to the sandbox's user, and fills it as that user from npm, once in a process", async () => {
    const s = settings();
    const volume = agentsVolumeName(s);
    const launcher = createLauncher(s);
    await Promise.all([launcher.agents(), launcher.agents()]);
    assert.deepEqual(lines(), [
      `GET /v1.45/volumes/${volume}`,
      "POST /v1.45/volumes/create",
      "POST /v1.45/containers/create",
      "POST /v1.45/containers/chown-1/start",
      "POST /v1.45/containers/chown-1/wait",
      "DELETE /v1.45/containers/chown-1?force=true",
      "POST /v1.45/containers/create",
      "POST /v1.45/containers/chown-1/start",
      "POST /v1.45/containers/chown-1/wait",
      "DELETE /v1.45/containers/chown-1?force=true",
    ]);
    assert.deepEqual(calls[1]!.body, { Name: volume, Labels: { "strut.agents": volume.slice("strut-agents-".length) } });
    assert.deepEqual(calls[2]!.body.Entrypoint, ["chown", "1000:1000", "/opt/agents"]);
    const fill = calls[6]!.body;
    assert.equal(fill.User, "1000:1000", "npm and any install script run as the sandbox's user");
    assert.equal(fill.Tty, true);
    assert.deepEqual(fill.Labels, { "strut.sandbox": "fill" });
    assert.deepEqual(fill.Entrypoint.slice(0, 2), ["/bin/sh", "-c"]);
    assert.match(fill.Entrypoint[2], /flock 9; \[ -f \.ready \] && exit 0; .* npm install; touch \.ready/);
    assert.deepEqual(JSON.parse(fill.Entrypoint[4]), AGENTS_MANIFEST);
    assert.deepEqual(fill.HostConfig.Mounts, [{ Type: "volume", Source: volume, Target: "/opt/agents", VolumeOptions: { NoCopy: true } }]);
    assert.deepEqual([fill.HostConfig.NetworkMode, fill.HostConfig.CapDrop, fill.HostConfig.SecurityOpt], ["strut-agents", ["ALL"], ["no-new-privileges"]]);

    calls = [];
    await launcher.agents();
    assert.deepEqual(calls, [], "filled in this process: nothing more");
  });

  it("on a box with network walls, the fill waits for its own, which one privileged command of the launcher's sets", async () => {
    const s = { ...settings(), strut: { host: "strut", port: 3000 } };
    reply = (c) => (c.url === "/v1.45/containers/chown-1/json" ? [200, { NetworkSettings: { Networks: { "strut-agents": { IPAddress: "172.20.0.4", IPPrefixLen: 16 } } } }] : undefined);
    await createLauncher(s).agents();
    const fill = calls.filter((c) => c.url === "/v1.45/containers/create")[1]!.body;
    assert.match(fill.Entrypoint[2], /^i=0; until \[ -e \/tmp\/walled \]; .* npm install; touch \.ready$/);
    const walls = calls.filter((c) => c.url === "/v1.45/containers/chown-1/exec");
    assert.equal(walls.length, 1);
    assert.deepEqual([walls[0]!.body.User, walls[0]!.body.Privileged, walls[0]!.body.Cmd[2]], ["0:0", true, '/usr/sbin/nft "$1" && touch /tmp/walled']);
  });

  it("says why a fill failed, from the container's log, and tries again on the next call", async () => {
    const launcher = createLauncher(settings());
    let fills = 0;
    reply = (c) => {
      if (c.method === "GET" && c.url.startsWith("/v1.45/volumes/")) return [200, {}];
      if (c.url === "/v1.45/containers/chown-1/wait" && calls.filter((x) => x.url === "/v1.45/containers/create").length % 2 === 0) {
        return [200, { StatusCode: ++fills === 1 ? 1 : 0 }];
      }
      if (c.url.startsWith("/v1.45/containers/chown-1/logs")) return [200, "npm error 404 Not Found - GET https://registry.npmjs.org/nope\n"];
      return undefined;
    };
    await assert.rejects(launcher.agents(), /installing the agent programs into strut-agents-[0-9a-f]{12} failed \(exit 1\): npm error 404 Not Found/);
    assert.ok(lines().includes("DELETE /v1.45/containers/chown-1?force=true"), "the fill container is removed");
    await launcher.agents();
    assert.equal(fills, 2);
  });

  it("the sweep removes the sandboxes of a journey's copy a dead process left, and the copies", async () => {
    const s = settings();
    const copy = join(s.dataDir, "journeys", "strut-journey-x");
    await mkdir(join(copy, "data", "sandboxes", "r-in-copy"), { recursive: true });
    await mkdir(join(s.dataDir, "sandboxes", "r-live"), { recursive: true });
    await mkdir(join(s.dataDir, "sandboxes", "x?force=1"), { recursive: true }); // no run's
    reply = (c) => (c.url.startsWith("/v1.45/containers/json") ? [200, []] : c.url.startsWith("/v1.45/volumes?") ? [200, { Volumes: [] }] : undefined);
    assert.deepEqual(await createLauncher(s).sweep(), ["r-live", "r-in-copy"]);
    assert.deepEqual(
      lines().filter((l) => l.startsWith("DELETE /v1.45/containers/")),
      ["DELETE /v1.45/containers/strut-sandbox-r-live?force=true", "DELETE /v1.45/containers/strut-sandbox-r-in-copy?force=true"],
    );
    await assert.rejects(stat(join(s.dataDir, "journeys")), { code: "ENOENT" });
    assert.deepEqual(await readdir(join(s.dataDir, "sandboxes")), []);
  });

  it("the sweep removes ended fill containers and every other set's volume no container uses", async () => {
    const s = settings();
    const current = agentsVolumeName(s);
    reply = (c) => {
      if (c.url.startsWith("/v1.45/containers/json")) return [200, c.url.includes("fill") ? [{ Id: "fill-9" }] : []];
      if (c.method === "GET" && c.url.startsWith("/v1.45/volumes?")) {
        return [200, { Volumes: [{ Name: current }, { Name: "strut-agents-0123456789ab" }, { Name: "strut-agents-aaaaaaaaaaaa" }, { Name: "strut-agents-mine" }] }];
      }
      if (c.url === "/v1.45/volumes/strut-agents-aaaaaaaaaaaa") return [409, { message: "volume is in use" }];
      return undefined;
    };
    await createLauncher(s).sweep();
    const deleted = lines().filter((l) => l.startsWith("DELETE"));
    assert.deepEqual(deleted, [
      "DELETE /v1.45/containers/fill-9?force=true",
      "DELETE /v1.45/volumes/strut-agents-0123456789ab",
      "DELETE /v1.45/volumes/strut-agents-aaaaaaaaaaaa",
    ], "never the current set, never a volume that isn't a set's; one in use stays (409)");
  });
});
