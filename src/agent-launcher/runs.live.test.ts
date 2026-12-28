/**
 * LIVE container-mode test: real runs whose programs start in real
 * sandboxes, through the rule createStrut puts in the bag (runs.ts) and the
 * launcher behind its socket (socket.ts). Skipped unless STRUT_TEST_DOCKER=1:
 *
 *   npm run test:docker          strut on this machine, its folders bind-mounted,
 *                                the launcher's end of the socket in this process
 *   npm run test:docker:linux    as on a box: strut in a container of its image,
 *                                as root, its data in a volume, the launcher in
 *                                a second container (scripts/test-docker-linux.sh).
 *                                The owner hand-off, the SSH agent's socket and
 *                                the network walls for real
 *
 * The second sets STRUT_TEST_DOCKER_DATA to strut's data folder and
 * STRUT_AGENT_LAUNCHER to the launcher's socket. Docker Desktop can't carry a
 * Unix socket through a bind mount (ENOTSUP), so on a Mac the first skips the
 * SSH case. It uses strut's image when one is local
 * (ghcr.io/stakwork/strut:*), otherwise node:22-bookworm-slim. Everything it
 * makes is removed at the end.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import http from "node:http";
import { existsSync } from "node:fs";
import { connect, type Server } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { buildAuthoringCapability } from "../authoring.js";
import { fileArtifactsCapability, httpCapability, shellCapability } from "../capabilities.js";
import { defineStep, flow, step, type StepRegistry } from "../core.js";
import { jobRoot } from "../jobs.js";
import { runWorkflow } from "../runner.js";
import { newSshKey, sshPublicKey } from "../ssh-agent.js";
import { createRegistry } from "../steps/registry.js";
import { MemoryRunStore } from "../store.js";
import { docker, DockerError } from "./docker.js";
import { createLauncher, type Launcher } from "./launcher.js";
import { launcherSettings, sandboxRule } from "./runs.js";
import { launcherAt, serveLauncher } from "./socket.js";
import { agentsVolumeName, homeVolume, sandboxName, type LauncherSettings } from "./shape.js";
import { createTurnDoors, sandboxListenBase } from "../turn-doors.js";
import { FileWorkspaceStore } from "../workspace.js";
import { buildRegistry } from "../steps/registry.js";
import { sandboxedSteps } from "../step-runner.js";

const live = process.env["STRUT_TEST_DOCKER"] === "1";
const host = process.env["DOCKER_HOST"];
const socketPath = host?.startsWith("unix://") ? host.slice("unix://".length) : "/var/run/docker.sock";
const onBox = process.env["STRUT_TEST_DOCKER_DATA"]; // strut's data folder, strut in a container
const api = docker(socketPath);
const tag = randomBytes(3).toString("hex");

async function pickImage(): Promise<string> {
  const images = await api.call<{ RepoTags: string[] | null }[]>("GET", "/images/json");
  const tags = images.flatMap((i) => i.RepoTags ?? []);
  const strut = tags.find((t) => t === "ghcr.io/stakwork/strut:stable") ?? tags.find((t) => t.startsWith("ghcr.io/stakwork/strut:"));
  if (strut) return strut;
  const fallback = "node:22-bookworm-slim";
  if (!tags.includes(fallback)) await api.call("POST", "/images/create?fromImage=node&tag=22-bookworm-slim");
  return fallback;
}

const gone = (name: string) =>
  api.call("GET", `/containers/${name}/json`).then(
    () => false,
    (e) => (e instanceof DockerError && e.status === 404 ? true : Promise.reject(e)),
  );

/** A local server speaking Anthropic's stream: each turn of the agent gets
 *  the next call from `calls`, its tool results kept in `bodies`. */
async function modelStub(calls: Array<{ name: string; input: unknown }>) {
  const sse = (o: unknown) => `event: ${(o as { type: string }).type}\ndata: ${JSON.stringify(o)}\n\n`;
  const toolUse = (n: number, name: string, input: unknown) =>
    sse({ type: "message_start", message: { id: `msg_${n}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }) +
    sse({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${n}`, name, input: {} } }) +
    sse({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } }) +
    sse({ type: "content_block_stop", index: 0 }) +
    sse({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } }) +
    sse({ type: "message_stop" });
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(raw);
      const call = calls[Math.min(bodies.length - 1, calls.length - 1)]!;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(toolUse(bodies.length, call.name, call.input));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const saved = Object.fromEntries(["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "AI_SDK_LOG_WARNINGS"].map((k) => [k, process.env[k]]));
  process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env["ANTHROPIC_API_KEY"] = "test-key";
  process.env["AI_SDK_LOG_WARNINGS"] = "false";
  return {
    bodies,
    close() {
      server.close();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

/** Whether the sandbox `name` is there, for a run's step to ask mid-run. */
const sandboxThere = defineStep({
  type: "test/sandbox-there",
  input: z.object({ run: z.string() }),
  output: z.any(),
  async run(cfg) {
    return !(await gone(sandboxName(cfg.run)));
  },
});

describe("container mode live (STRUT_TEST_DOCKER=1)", { skip: live ? false : "STRUT_TEST_DOCKER not set" }, () => {
  let root: string;
  let settings: LauncherSettings;
  let launcher: Launcher;
  let registry: StepRegistry;
  let services: Record<string, unknown>;
  const person = `test-person-${tag}`;
  const job = `test-${tag}/review`;
  const runFolder = (run: string) => join(settings.dataDir, "artifacts", run);
  let sshKey: string;
  let server: Server | undefined;

  before(async () => {
    if (onBox) {
      // The launcher's container has its own settings: strut knows its data folder and the socket.
      settings = launcherSettings(onBox, {});
      await mkdir(settings.stepsDir, { recursive: true });
      launcher = launcherAt(process.env["STRUT_AGENT_LAUNCHER"]!, settings.dataDir);
      console.log(`[runs live] the launcher's container at ${process.env["STRUT_AGENT_LAUNCHER"]}, data ${onBox}, uid ${process.getuid?.()}`);
    } else {
      root = await mkdtemp(join(tmpdir(), "strut-runs-live-"));
      settings = {
        ...launcherSettings(join(root, "data"), {}),
        socketPath,
        image: await pickImage(),
        limits: { pids: 256, memory: 512 * 1024 * 1024, cpus: 1 },
        agentsVolume: `strut-test-agents-${tag}`,
      };
      await mkdir(settings.stepsDir, { recursive: true });
      server = await serveLauncher(createLauncher(settings), join(root, "l.sock"), settings.dataDir);
      launcher = launcherAt(join(root, "l.sock"), settings.dataDir);
      console.log(`[runs live] image: ${settings.image}, socket: ${socketPath}, data: bind mounts, uid ${process.getuid?.()}`);
    }
    registry = await createRegistry([sandboxThere]);
    sshKey = newSshKey();
    services = {
      shell: shellCapability(),
      artifacts: fileArtifactsCapability(join(settings.dataDir, "artifacts")),
      dataDir: settings.dataDir,
      secrets: { get: async (name: string) => (name === "SSH_KEY" ? sshKey : undefined) },
      sandboxFor: sandboxRule(launcher, settings),
    };
    services["authoring"] = buildAuthoringCapability({ workspace: undefined as never, store: new MemoryRunStore(), getRegistry: async () => registry, services });
    // What no sandbox may see: the deployment's secrets, another job's folder.
    await writeFile(join(settings.dataDir, "secrets.json"), '{"KEY":"not for a sandbox"}\n');
    await mkdir(jobRoot(settings.dataDir, "someone-else"), { recursive: true });
    await writeFile(join(jobRoot(settings.dataDir, "someone-else"), "theirs.txt"), "theirs\n");
  });

  after(async () => {
    await launcher?.sweep().catch(() => {});
    server?.close();
    for (const v of [!onBox && settings && agentsVolumeName(settings), homeVolume(person)]) if (v) await api.call("DELETE", `/volumes/${v}`).catch(() => {});
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("exec: in the run's own sandbox, in its folder, as the sandbox's user; the files are strut's to read", async () => {
    const wf = flow("live-exec", { input: z.any(), steps: [step("x", "exec", { cmd: "sh", args: ["-c", 'echo "$PWD $(id -u) $HOME"; echo made > made.txt'] })] });
    const res = await runWorkflow(wf, {}, registry, { services, actor: person });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    assert.equal((res.output as { stdout: string }).stdout, `${runFolder(res.runId)} 1000 /home/agent\n`);
    assert.equal(await readFile(join(runFolder(res.runId), "made.txt"), "utf8"), "made\n");
    assert.ok(await gone(sandboxName(res.runId)), "removed when the run ended");
  });

  it("a child run's exec through meta/run-step: a sandbox of its own, on the same job's folder, gone when the child ends", async () => {
    const wf = flow("live-child", {
      input: z.any(),
      steps: [
        step("own", "exec", { cmd: "sh", args: ["-c", "hostname"] }),
        step("child", "meta/run-step", { type: "exec", config: { cmd: "sh", args: ["-c", "hostname; echo from-child > child.txt"], cwd: jobRoot(settings.dataDir, job) } }),
        step("after", "test/sandbox-there", { run: "{{ child.runId }}" }),
        step("still", "test/sandbox-there", { run: "{{ $runId }}" }),
        step("out", "pack", { own: "{{ own }}", child: "{{ child }}", after: "{{ after }}", still: "{{ still }}" }),
      ],
    });
    const res = await runWorkflow(wf, {}, registry, { services, job, actor: person });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    const out = res.output as Record<string, unknown>;
    const own = (out["own"] as { stdout: string }).stdout.trim();
    const child = out["child"] as { runId: string; output: { stdout: string } };
    assert.notEqual(child.output.stdout.trim().split("\n")[0], own, "not the parent's sandbox");
    assert.equal(await readFile(join(jobRoot(settings.dataDir, job), "child.txt"), "utf8"), "from-child\n");
    assert.equal(out["after"], false, "the child's sandbox is gone when the child ends");
    assert.equal(out["still"], true, "while the parent's is there");
    assert.ok(await gone(sandboxName(res.runId)));
  });

  it("no secrets.json, no other job's folder and no Docker socket in a run's sandbox", async () => {
    const look = (p: string) => `test -e ${p} && echo "SEES ${p}" || echo "no ${p}"`;
    const paths = [join(settings.dataDir, "secrets.json"), jobRoot(settings.dataDir, "someone-else"), "/var/run/docker.sock", "/run/docker.sock"];
    const wf = flow("live-walls", { input: z.any(), steps: [step("x", "exec", { cmd: "sh", args: ["-c", paths.map(look).join("; ")] })] });
    const res = await runWorkflow(wf, {}, registry, { services, job, actor: person });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    assert.equal((res.output as { stdout: string }).stdout, paths.map((p) => `no ${p}\n`).join(""));
  });

  // plans/agent-containers.md Validation 1, 4, 5 and 9, as on a box.
  describe("the walls, with the launcher in its own container", { skip: onBox ? false : "npm run test:docker:linux" }, () => {
    /** What an exec in a sandbox prints, under the job. */
    const inside = async (script: string) => {
      const res = await runWorkflow(flow("live-walls-box", { input: z.any(), steps: [step("x", "exec", { cmd: "sh", args: ["-c", script] })] }), {}, registry, { services, job, actor: person });
      assert.equal(res.status, "success", JSON.stringify(res.error));
      return { run: res.runId, out: (res.output as { stdout: string }).stdout };
    };

    it("its own run and job and nothing else of strut's: no data folder, no other job, no process of strut's, no socket", async () => {
      const data = settings.dataDir;
      const { run, out } = await inside(
        `ls -A ${data}; echo --; ls -A ${data}/artifacts; echo --; ls -A ${data}/jobs; echo --; ls -A ${data}/sandboxes; echo --; ` +
          `cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -c in-struts-environment; echo --; ` +
          `cat /proc/[0-9]*/cmdline | tr '\\0' ' ' | grep -c 'runs[.]live'; echo --; ls -A /run/strut-launcher /var/run/docker.sock 2>/dev/null | wc -l; echo --; touch ${data}/steps/mine 2>/dev/null && echo wrote || echo read-only`,
      );
      assert.equal(process.env["STRUT_TEST_ONLY_STRUTS"], "in-struts-environment", "there to be found");
      assert.deepEqual(out.trim().split(/\n?--\n/), ["artifacts\njobs\nsandboxes\nsteps", run, encodeURIComponent(job), run, "0", "0", "0", "read-only"]);
    });

    it("the internet and strut's port answer; the metadata address, Neo4j, another sandbox, the host and strut's other ports don't", async () => {
      const own = http.createServer((_q, r) => r.end("strut"));
      const other = http.createServer((_q, r) => r.end("strut's own business"));
      await new Promise<void>((r) => own.listen(3000, "0.0.0.0", r));
      await new Promise<void>((r) => other.listen(9999, "0.0.0.0", r));
      const testName = process.env["STRUT_TEST_DOCKER_LABEL"]!;
      const listen = (ports: number[]) => `for (const p of ${JSON.stringify(ports)}) require("node:http").createServer((q, r) => r.end("here")).listen(p, "0.0.0.0", () => console.log("up"))`;
      const image = (await api.call("GET", `/containers/${testName}-strut/json`)).Image as string;
      const addressOf = async (name: string) => Object.values((await api.call("GET", `/containers/${name}/json`)).NetworkSettings.Networks as Record<string, { IPAddress: string; Gateway: string }>)[0]!;
      const box = sandboxRule(launcher, settings)({ run: `other${tag}` });
      const answers = async (host: string, port: number) => {
        for (let i = 0; i < 40; i++) {
          const up = await new Promise<boolean>((r) => {
            const c = connect({ host, port, timeout: 1000 }, () => (c.destroy(), r(true)));
            c.on("error", () => r(false)).on("timeout", () => (c.destroy(), r(false)));
          });
          if (up) return true;
          await new Promise((r) => setTimeout(r, 250));
        }
        return false;
      };
      try {
        const stand = async (name: string, ports: number[], network: string) => {
          await api.call("POST", `/containers/create?name=${testName}-${name}`, { Image: image, Entrypoint: ["node", "-e", listen(ports)], Labels: { "strut.test": testName }, HostConfig: { NetworkMode: network } });
          await api.call("POST", `/containers/${testName}-${name}/start`);
          return (await addressOf(`${testName}-${name}`)).IPAddress;
        };
        // Neo4j, stood in for: on Docker's default network, as another service of the box is on the stack's.
        const neo4j = await stand("neo4j", [7687], "bridge");
        // A neighbour with no walls of its own, on the sandboxes' network: what a sandbox would reach there without its walls.
        const neighbour = await stand("neighbour", [8080, 53], testName);
        // Another run's sandbox, with a server of its own, on a name server's port too.
        const p = box.start({ cmd: "node", args: ["-e", listen([8080, 53])], cwd: box.folders[0]! });
        await new Promise((r) => p.stdout.once("data", r));
        const { IPAddress: another, Gateway: gateway } = await addressOf(sandboxName(`other${tag}`));
        for (const [host, port] of [[neo4j, 7687], [neighbour, 8080], [neighbour, 53]] as const) assert.ok(await answers(host, port), `${host}:${port} is up, and answers strut's container`);

        const open = ["http://strut:3000/", "https://registry.npmjs.org/ms"];
        const closed = ["http://169.254.169.254/latest/meta-data/", "http://169.254.170.2/", `http://${neo4j}:7687/`, `http://${neighbour}:8080/`, `http://${neighbour}:53/`, `http://${another}:8080/`, `http://${another}:53/`, "http://strut:9999/", `http://${gateway}:22/`, "http://host.docker.internal/"];
        const { out } = await inside(`for u in ${[...open, ...closed].join(" ")}; do curl -s -m 5 -o /dev/null "$u"; echo "$u $?"; done; /usr/sbin/nft flush ruleset 2>/dev/null; echo "undone $?"`);
        // curl's 7 is refused at once, by the walls: a silent address would be 28, a time-out.
        const noName = /host\.docker\.internal\/ (6|7)/;
        const lines = out.trim().split("\n");
        assert.deepEqual(lines.filter((l) => !l.includes("host.docker.internal")), [...open.map((u) => `${u} 0`), ...closed.filter((u) => !u.includes("host.docker")).map((u) => `${u} 7`), "undone 1"]);
        assert.match(out, noName);
      } finally {
        own.close();
        other.close();
        await box.remove();
        for (const name of ["neo4j", "neighbour"]) await api.call("DELETE", `/containers/${testName}-${name}?force=true`).catch(() => {});
      }
    });

    it("the launcher takes no name, mount or folder that isn't a sandbox's", async () => {
      await assert.rejects(launcher.sandbox({ run: `no${tag}`, job: ".." }), /sandbox refused: job folder/);
      await assert.rejects(launcher.sandbox({ run: `no${tag}`, mounts: ["/"] } as never), /not a request the launcher takes/);
      await assert.rejects(launcherAt(process.env["STRUT_AGENT_LAUNCHER"]!, "/data").sweep(), /strut's data folder is \/data and the launcher's is/);
      assert.ok(await gone(sandboxName(`no${tag}`)));
    });
  });

  it("a conversation's earlier jobs: read in the sandbox, never written", async () => {
    const earlier = `test-${tag}/earlier`;
    await mkdir(jobRoot(settings.dataDir, earlier), { recursive: true });
    await writeFile(join(jobRoot(settings.dataDir, earlier), "report.md"), "what the job found\n");
    const there = jobRoot(settings.dataDir, earlier);
    const wf = flow("live-reads", { input: z.any(), steps: [step("x", "exec", { cmd: "sh", args: ["-c", `cat ${there}/report.md; touch ${there}/mine 2>/dev/null && echo wrote || echo read-only`] })] });
    const res = await runWorkflow(wf, {}, registry, { services, job, actor: person, readJobs: [earlier] });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    assert.equal((res.output as { stdout: string }).stdout, "what the job found\nread-only\n");
    assert.equal(existsSync(join(there, "mine")), false);
  });

  it("the agent's bash: in the run's sandbox, in the job's folder", async () => {
    const stub = await modelStub([
      { name: "bash", input: { command: 'echo "$PWD $(id -u)"; ls' } },
      { name: "final_answer", input: { answer: "done" } },
    ]);
    try {
      await writeFile(join(jobRoot(settings.dataDir, job), "README.md"), "# a job\n");
      const wf = flow("live-bash", {
        input: z.any(),
        steps: [step("a", "agent", { cwd: jobRoot(settings.dataDir, job), system: "sys", prompt: "go", model: "claude-sonnet-4-5", finalAnswer: "Report.", toolFilter: ["bash"] })],
      });
      const res = await runWorkflow(wf, {}, registry, { services, job, actor: person });
      assert.equal(res.status, "success", JSON.stringify(res.error));
      assert.match(stub.bodies[1] ?? "", new RegExp(`${jobRoot(settings.dataDir, job).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} 1000\\\\nREADME\\.md`));
      assert.ok(await gone(sandboxName(res.runId)));
    } finally {
      stub.close();
    }
  });

  it("what strut wrote before the first program is the sandbox user's: it can change it", async () => {
    const mine = join(jobRoot(settings.dataDir, job), "from-strut");
    await mkdir(mine, { recursive: true });
    await writeFile(join(mine, "file.txt"), "strut wrote this\n");
    const wf = flow("live-owner", { input: z.any(), steps: [step("x", "exec", { cmd: "sh", args: ["-c", "echo and-the-sandbox >> file.txt && touch new && stat -c %u file.txt new"], cwd: mine })] });
    const res = await runWorkflow(wf, {}, registry, { services, job, actor: person });
    assert.equal(res.status, "success", JSON.stringify(res.error));
    assert.equal((res.output as { stdout: string }).stdout, "1000\n1000\n");
    assert.equal(await readFile(join(mine, "file.txt"), "utf8"), "strut wrote this\nand-the-sandbox\n");
  });

  it("what the agent's edit tool makes mid-run is the sandbox user's: its bash changes it, writes beside it and removes it; strut's temp folder is out of its reach", async () => {
    // The first bash makes the sandbox, so the hand-off of the whole folder is over before the edit.
    const inStrutsTmp = join(tmpdir(), `strut-edit-${tag}.txt`);
    const stub = await modelStub([
      { name: "bash", input: { command: "echo first" } },
      { name: "str_replace_based_edit_tool", input: { command: "create", path: "made/by/edit.txt", file_text: "strut wrote this\n" } },
      { name: "bash", input: { command: "echo and-the-sandbox >> made/by/edit.txt && touch made/by/new && stat -c %u made made/by made/by/edit.txt && cat made/by/edit.txt && rm -r made && echo removed" } },
      // strut's own temp folder: the sandbox's bash would never see a file made there.
      { name: "str_replace_based_edit_tool", input: { command: "create", path: inStrutsTmp, file_text: "nowhere\n" } },
      { name: "final_answer", input: { answer: "done" } },
    ]);
    try {
      const wf = flow("live-edit", {
        input: z.any(),
        steps: [step("a", "agent", { cwd: jobRoot(settings.dataDir, job), system: "sys", prompt: "go", model: "claude-sonnet-4-5", finalAnswer: "Report.", toolFilter: ["bash", "str_replace_based_edit_tool"] })],
      });
      const res = await runWorkflow(wf, {}, registry, { services, job, actor: person });
      assert.equal(res.status, "success", JSON.stringify(res.error));
      assert.match(stub.bodies[3] ?? "", /1000\\n1000\\n1000\\nstrut wrote this\\nand-the-sandbox\\nremoved/);
      assert.ok(!existsSync(join(jobRoot(settings.dataDir, job), "made")));
      assert.match(stub.bodies[4] ?? "", /escapes the working directory/);
      assert.ok(!existsSync(inStrutsTmp));
    } finally {
      stub.close();
    }
  });

  it("ssh-add -L in the sandbox lists the person's key, and no key file is there", async (t) => {
    if (!onBox && process.platform === "darwin") return t.skip("Docker Desktop can't carry a Unix socket through a bind mount: npm run test:docker:linux");
    const stub = await modelStub([
      { name: "bash", input: { command: 'ssh-add -L; echo "sock=$SSH_AUTH_SOCK"; grep -rl "PRIVATE KEY" "$PWD" /home/agent /tmp 2>/dev/null | wc -l' } },
      { name: "final_answer", input: { answer: "done" } },
    ]);
    try {
      const wf = flow("live-ssh", {
        input: z.any(),
        steps: [step("a", "agent", { cwd: jobRoot(settings.dataDir, job), system: "sys", prompt: "go", model: "claude-sonnet-4-5", finalAnswer: "Report.", toolFilter: ["bash"], sshKeys: ["SSH_KEY"] })],
      });
      const res = await runWorkflow(wf, {}, registry, { services, job, actor: person });
      assert.equal(res.status, "success", JSON.stringify(res.error));
      const result = stub.bodies[1] ?? "";
      const publicKey = sshPublicKey(sshKey).publicKey.split(" ").slice(0, 2).join(" ");
      assert.ok(result.includes(publicKey), `the key is listed: ${result.slice(-600)}`);
      assert.match(result, new RegExp(`sock=${join(settings.dataDir, "sandboxes", res.runId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/ssh-[0-9a-f]{8}\\.sock`));
      assert.match(result, /\\n0\\n/, "no file holds a private key");
    } finally {
      stub.close();
    }
  });

  it("a sandbox that can't start fails the run with no_sandbox:", async () => {
    const broken = { ...settings, image: `ghcr.io/stakwork/strut:no-such-tag-${tag}` };
    const noLauncher = onBox ? launcherAt("/run/strut-launcher/none.sock", settings.dataDir, 300) : createLauncher(broken);
    const bag = { ...services, sandboxFor: sandboxRule(noLauncher, broken) };
    const res = await runWorkflow(flow("live-no-image", { input: z.any(), steps: [step("x", "exec", { cmd: "true" })] }), {}, registry, { services: bag });
    assert.equal(res.status, "error");
    assert.match(res.error!.message, onBox ? /^no_sandbox: the agent launcher at .* does not answer/ : /^no_sandbox: docker POST \/containers\/create.*: 404/);
  });

  it("a restart leaves no sandbox behind: the boot sweep removes what a dead process left", async () => {
    const box = sandboxRule(launcher, settings)({ run: `dead${tag}` });
    await mkdir(box.folders[0]!, { recursive: true });
    const p = box.start({ cmd: "sh", args: ["-c", "echo up; sleep 300"], cwd: box.folders[0]! });
    await new Promise((r) => p.stdout.once("data", r)); // made and running; then "the process dies"
    assert.equal(await gone(sandboxName(`dead${tag}`)), false);
    const swept = await launcher.sweep();
    assert.ok(swept.includes(`dead${tag}`));
    assert.ok(await gone(sandboxName(`dead${tag}`)));
    assert.equal(existsSync(join(settings.dataDir, "sandboxes", `dead${tag}`)), false);
    await p.exit.catch(() => {}); // ended with its sandbox
  });

  it("an ACP agent's turn: in the run's sandbox and the job's folder, on a gateway grant revoked at the end, its door reached from there", async () => {
    // strut's door on this machine; from a sandbox, through the host's name
    // (or, with strut in a container, strut's name and port on the
    // sandboxes' network, the one address of the box they reach).
    const hits: string[] = [];
    const door = http.createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((r) => door.listen(onBox ? 3000 : 0, onBox ? "0.0.0.0" : "127.0.0.1", r));
    const port = (door.address() as { port: number }).port;
    const doors = createTurnDoors(() => undefined, () => (onBox ? "http://strut:3000" : sandboxListenBase(port)));
    const revoked: string[] = [];
    const llm = {
      grant: async () => ({ id: "g-live", env: { ANTHROPIC_BASE_URL: "https://gateway.example/anthropic", ANTHROPIC_API_KEY: "vk-live" }, expiresAt: "2099-01-01T00:00:00Z" }),
      revoke: async (id: string) => void revoked.push(id),
    };
    const folder = jobRoot(settings.dataDir, job);
    await writeFile(
      join(folder, "agent.cjs"),
      `
const fs = require("node:fs");
const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let servers = [];
rl.on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  if (m.method === "session/new") { servers = m.params.mcpServers; return send({ id: m.id, result: { sessionId: "s1" } }); }
  if (m.method === "session/prompt") {
    const s = servers[0];
    const headers = Object.fromEntries((s ? s.headers : []).map((h) => [h.name, h.value]));
    const door = s ? await fetch(s.url, { method: "POST", headers, body: "{}" }).then((r) => r.status, (e) => String(e.cause?.code ?? e)) : null;
    fs.writeFileSync("acp-turn.json", JSON.stringify({ uid: process.getuid(), home: process.env.HOME, cwd: process.cwd(), base: process.env.ANTHROPIC_BASE_URL ?? null, door, url: s?.url ?? null }));
    send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } } } });
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );
    try {
      const wf = flow("live-acp", {
        input: z.any(),
        steps: [step("t", "acp/prompt", { agent: `node ${join(folder, "agent.cjs")}`, cwd: folder, prompt: "go", mode: "auto", agentTools: ["test/sandbox-there"] })],
      });
      const res = await runWorkflow(wf, {}, registry, { services: { ...services, turnDoors: doors.capability, llm }, job, actor: person });
      assert.equal(res.status, "success", JSON.stringify(res.error));
      assert.equal((res.output as { text: string }).text, "Done.");
      const seen = JSON.parse(await readFile(join(folder, "acp-turn.json"), "utf8"));
      assert.deepEqual([seen.uid, seen.home, seen.cwd, seen.base], [1000, "/home/agent", folder, "https://gateway.example/anthropic"]);
      assert.equal(seen.door, 200, `the door at ${seen.url} answers from the sandbox`);
      assert.match(hits[0] ?? "", /^POST \/mcp\/turns\/[0-9a-f-]{36}$/);
      assert.deepEqual(revoked, ["g-live"]);
      assert.ok(await gone(sandboxName(res.runId)));
    } finally {
      door.close();
    }
  });

  it("a custom step: written, run, edited and run again with no ask, its code in each run's sandbox as the sandbox's user; its http call recorded by a cassette", async () => {
    // strut's side of the wire: a page only this machine serves.
    const page = http.createServer((_req, res) => res.end("the page"));
    await new Promise<void>((r) => page.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(page.address() as { port: number }).port}/page`;
    // The workspace's custom steps folder is the one every sandbox mounts.
    const workspace = new FileWorkspaceStore(settings.dataDir);
    assert.equal(await workspace.materializeCustomSteps(), join(settings.stepsDir, "custom"));
    const sandboxed = sandboxedSteps({ sandboxFor: services["sandboxFor"] as never, cacheDir: join(settings.dataDir, "steps", "_definitions") });
    const loadVersion = (name: string, version: string) => workspace.materializeStepVersion(name, version);
    const getRegistry = async () => (await buildRegistry(await workspace.materializeCustomSteps(), { sandboxed, loadVersion })).registry;
    const bag: Record<string, unknown> = { ...services, http: httpCapability() };
    const authoring = buildAuthoringCapability({ workspace, store: new MemoryRunStore(), getRegistry, services: bag, dataDir: settings.dataDir });
    bag["authoring"] = authoring;
    const code = (says: string) => `import { z, defineStep, dumpYaml } from "strut";

export default defineStep({
  type: "live/probe",
  description: "Where it runs.",
  input: z.object({ url: z.string() }),
  output: z.any(),
  async run(cfg, ctx) {
    const page = await ctx.services.http(cfg.url);
    let refused = "";
    try { await ctx.services.secrets.forPrincipal("pk:someone"); } catch (e: any) { refused = e.message; }
    return { says: "${says}", uid: process.getuid?.(), cwd: process.cwd(), body: page.body, refused, yaml: dumpYaml({ b: 2 }) };
  },
});
`;
    try {
      let t = performance.now();
      const made = (await authoring.createStep("live/probe", code("one"))) as Record<string, unknown>;
      const create = performance.now() - t;
      assert.equal(made["ok"], true, JSON.stringify(made));
      t = performance.now();
      const first = await authoring.runStep("live/probe", { config: { url }, cassette: "record" });
      const run = performance.now() - t;
      assert.equal(first.status, "success", JSON.stringify(first.error));
      const out = first.output as Record<string, unknown>;
      assert.deepEqual([out["says"], out["uid"], out["cwd"], out["body"], out["yaml"]], ["one", 1000, join(settings.dataDir, "artifacts", first.runId), "the page", "b: 2\n"]);
      assert.match(String(out["refused"]), /secrets\.forPrincipal is not one a custom step reaches/);
      assert.equal(first.recorded, 1, "the http call went home, through the cassette");
      assert.ok(await gone(sandboxName(first.runId)));

      const edited = (await authoring.editStep("live/probe", { edits: [{ old: '"one"', new: '"two"' }] } as never)) as Record<string, unknown>;
      assert.equal(edited["ok"], true, JSON.stringify(edited));
      const second = await authoring.runStep("live/probe", { config: { url } });
      assert.equal(second.status, "success", JSON.stringify(second.error));
      assert.equal((second.output as Record<string, unknown>)["says"], "two", "the edit runs at once");
      const pinned = await runWorkflow(flow("live-pinned", { input: z.any(), steps: [step("x", `live/probe@${made["version"]}`, { url })] }), {}, await getRegistry(), { services: bag });
      assert.equal(pinned.status, "success", JSON.stringify(pinned.error));
      assert.equal((pinned.output as Record<string, unknown>)["says"], "one", "a pinned version is the one it names");

      const broken = (await authoring.editStep("live/probe", { edits: [{ old: "export default", new: "throw new Error('not today'); export default" }] } as never)) as Record<string, unknown>;
      assert.match(String(broken["error"]), /failed to load: .*not today/, "its import error, read in a sandbox");
      console.log(`[runs live] a custom step: create (its definition read in a throwaway sandbox) ${Math.round(create)} ms; a run of it (sandbox, runner, the step, removal) ${Math.round(run)} ms`);
    } finally {
      page.close();
    }
  });
});
