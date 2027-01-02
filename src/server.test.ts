import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * `src/server.ts` boots the default server only when it IS the process
 * entry. The old check (`argv[1].endsWith("server.js")`) started it inside
 * any host whose own entry was called `server.js` and imported the barrel.
 * Under pm2, `argv[1]` is pm2's wrapper and the script it runs is the env's
 * `pm_exec_path` (pm2's lib/ProcessContainerFork.js imports it).
 *
 * Every case spawns a real child (`node --import tsx <entry>`, the
 * Dockerfile's CMD shape) on the fs backend with a throwaway workspace and
 * STRUT_PORT=0. On the `ready` line `listen()` prints on stdout it is sent
 * SIGTERM, and the case settles once it exits — its stop handler writes
 * into the workspace (`stopped.json`), so the scratch folder is removed
 * only after — or on a timeout.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BARREL = path.join(ROOT, "src", "index.ts");
const SERVER = path.join(ROOT, "src", "server.ts");

type Outcome = { ready: boolean; exited: boolean; code: number | null; stdout: string; stderr: string };

function boot(entry: string, workspace: string, timeoutMs: number, extraEnv: NodeJS.ProcessEnv = {}): Promise<Outcome> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...extraEnv,
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      TMPDIR: process.env["TMPDIR"],
      STRUT_PORT: "0",
      STRUT_HOST: "127.0.0.1",
      STRUT_WORKSPACE_BACKEND: "fs",
      STRUT_WORKSPACE: workspace,
      STRUT_SCHEDULER: "0",
      STRUT_AUTO_RESUME: "0",
    };
    const child = spawn(process.execPath, ["--import", "tsx", entry], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let ready = false;
    let settled = false;
    const finish = (o: Omit<Outcome, "stdout" | "stderr">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...o, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ready, exited: false, code: null });
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      stdout += String(d);
      if (!ready && stdout.includes('"event":"ready"')) {
        ready = true;
        child.kill("SIGTERM"); // settles on its exit, below
      }
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("exit", (code) => finish({ ready, exited: true, code }));
  });
}

describe("server.ts as the process entry", { concurrency: true }, () => {
  let scratch: string;
  before(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "strut-server-main-"));
  });
  after(() => rmSync(scratch, { recursive: true, force: true }));

  it("a host entry named server.js that imports the barrel does not boot the default server", async () => {
    const hostDir = path.join(scratch, "host");
    const entry = path.join(hostDir, "server.js");
    mkdirSync(hostDir);
    writeFileSync(
      entry,
      `import ${JSON.stringify(pathToFileURL(BARREL).href)};\n` +
        `console.log("host: imported strut from " + process.argv[1]);\n`,
    );
    const res = await boot(entry, path.join(scratch, "host-ws"), 60_000);
    assert.match(res.stdout, /host: imported strut from .*server\.js/, res.stderr);
    assert.equal(res.ready, false, `default server booted inside the host:\n${res.stdout}`);
    assert.equal(res.exited, true, `host process kept alive:\n${res.stdout}\n${res.stderr}`);
    assert.equal(res.code, 0, res.stderr);
  });

  it("run directly, it boots and prints the ready line; its SIGTERM records a clean stop", async () => {
    const ws = path.join(scratch, "direct-ws");
    const res = await boot(SERVER, ws, 60_000);
    assert.equal(res.ready, true, `${res.stdout}\n${res.stderr}`);
    assert.equal(res.exited, true, `did not exit on SIGTERM:\n${res.stderr}`);
    // The next boot resumes what this stop cut off as a planned restart (RUN_CONTROL_SPEC §5.3).
    assert.ok(existsSync(path.join(ws, "stopped.json")), `no stopped.json after SIGTERM:\n${res.stderr}`);
  });

  it("run through a symlink, it still boots", async () => {
    const link = path.join(scratch, "linked-server.ts");
    symlinkSync(SERVER, link);
    const res = await boot(link, path.join(scratch, "link-ws"), 60_000);
    assert.equal(res.ready, true, `${res.stdout}\n${res.stderr}`);
  });

  /** pm2's wrapper, as lib/ProcessContainerFork.js does it. */
  const pm2Wrapper = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    const wrapper = path.join(dir, "ProcessContainerFork.js");
    writeFileSync(wrapper, `import(require("node:url").pathToFileURL(process.env.pm_exec_path).href);\n`);
    writeFileSync(path.join(dir, "package.json"), `{ "type": "commonjs" }\n`);
    return wrapper;
  };

  it("run by pm2 (argv[1] is pm2's wrapper, pm_exec_path is this file), it boots", async () => {
    const wrapper = pm2Wrapper(path.join(scratch, "pm2-direct"));
    const res = await boot(wrapper, path.join(scratch, "pm2-ws"), 60_000, { pm_exec_path: SERVER });
    assert.equal(res.ready, true, `${res.stdout}\n${res.stderr}`);
  });

  it("a host run by pm2 that imports the barrel does not boot the default server", async () => {
    const hostDir = path.join(scratch, "pm2-host");
    const entry = path.join(hostDir, "server.js");
    const wrapper = pm2Wrapper(path.join(scratch, "pm2-host-wrapper"));
    mkdirSync(hostDir);
    writeFileSync(path.join(hostDir, "package.json"), `{ "type": "module" }\n`);
    writeFileSync(
      entry,
      `import ${JSON.stringify(pathToFileURL(BARREL).href)};\n` +
        `console.log("host: imported strut under pm2 from " + process.env.pm_exec_path);\n`,
    );
    const res = await boot(wrapper, path.join(scratch, "pm2-host-ws"), 60_000, { pm_exec_path: entry });
    assert.match(res.stdout, /host: imported strut under pm2 from .*server\.js/, res.stderr);
    assert.equal(res.ready, false, `default server booted inside the host:\n${res.stdout}`);
    assert.equal(res.exited, true, `host process kept alive:\n${res.stdout}\n${res.stderr}`);
    assert.equal(res.code, 0, res.stderr);
  });

  it("prefixes startup and HTTP logs with ISO 8601 timestamps and adds timestamp to the JSON ready line", async () => {
    const ws = path.join(scratch, "timestamps-ws");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      TMPDIR: process.env["TMPDIR"],
      STRUT_PORT: "0",
      STRUT_HOST: "127.0.0.1",
      STRUT_WORKSPACE_BACKEND: "fs",
      STRUT_WORKSPACE: ws,
      STRUT_SCHEDULER: "0",
      STRUT_AUTO_RESUME: "0",
    };
    const child = spawn(process.execPath, ["--import", "tsx", SERVER], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let readyLine: { timestamp?: string; event?: string; port?: number; host?: string } | null = null;
    const settled = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`timed out waiting for server\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, 60_000);
      child.stdout.on("data", (d) => {
        stdout += String(d);
        if (!readyLine) {
          for (const line of stdout.split("\n")) {
            try {
              const parsed = JSON.parse(line);
              if (parsed?.event === "ready") {
                readyLine = parsed;
                void fetch(`http://127.0.0.1:${parsed.port}/health`)
                  .then((r) => r.text())
                  .finally(() => child.kill("SIGTERM"));
                break;
              }
            } catch {
              // plain log line
            }
          }
        }
      });
      child.stderr.on("data", (d) => { stderr += String(d); });
      child.on("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await settled;

    const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    const ISO_PREFIX_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;
    assert.ok(readyLine, `no JSON ready line found:\n${stdout}\n${stderr}`);
    assert.match(readyLine!.timestamp ?? "", ISO_RE, `ready line missing ISO timestamp: ${JSON.stringify(readyLine)}`);
    assert.ok(typeof readyLine!.port === "number" && readyLine!.port > 0);
    assert.equal(readyLine!.host, "127.0.0.1");

    const lines = stdout.split("\n").filter((l) => l.trim().length > 0);
    assert.ok(lines.some((l) => ISO_PREFIX_RE.test(l) && l.includes("strut workspace:")), stdout);
    assert.ok(lines.some((l) => ISO_PREFIX_RE.test(l) && l.includes("strut steps:")), stdout);
    assert.ok(lines.some((l) => ISO_PREFIX_RE.test(l) && l.includes("strut server:")), stdout);
    assert.ok(lines.some((l) => ISO_PREFIX_RE.test(l) && l.includes("<-- GET /health")), stdout);
    assert.ok(lines.some((l) => ISO_PREFIX_RE.test(l) && l.includes("--> GET /health")), stdout);
    for (const line of lines) {
      if (line.startsWith("{")) {
        const parsed = JSON.parse(line) as { timestamp?: string };
        assert.match(parsed.timestamp ?? "", ISO_RE, `JSON line missing ISO timestamp: ${line}`);
      } else {
        assert.match(line, ISO_PREFIX_RE, `log line missing ISO timestamp prefix: ${line}`);
      }
    }
  });
});
