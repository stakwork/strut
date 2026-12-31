/**
 * Custom steps in the sandbox (src/step-runner.ts), offline: the runner as a
 * local child of this process, with this checkout's tsx and zod, against a
 * custom steps folder of its own. The sandbox itself is the live suite's
 * (src/agent-launcher/runs.live.test.ts).
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { fileArtifactsCapability } from "./capabilities.js";
import { flow, step } from "./core.js";
import { runWorkflow } from "./runner.js";
import { ensureEsmScope } from "./workspace.js";
import { startLocal, type Program, type SandboxFor } from "./shell.js";
import { hashedUrl } from "./strut-resolve-hook.js";
import { buildRegistry, loadErrorOf } from "./steps/registry.js";
import { sandboxedSteps, startRunner } from "./step-runner.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const ECHO = `import { z, defineStep, dumpYaml, type StepContext } from "strut";
import { greet } from "./_shared.js";

(globalThis as any).__echoImportedHere = true;
const times: number = 2;

export default defineStep({
  type: "echo",
  description: "Says what it got.",
  secrets: ["ECHO_TOKEN"],
  effect: "read",
  input: z.object({ name: z.string().describe("who to greet"), times: z.number().default(times) }),
  output: z.any(),
  async describe(cfg) {
    return { title: "Echo " + cfg.name };
  },
  async run(cfg, ctx) {
    console.log("a step's own line on stdout");
    await ctx.emit({ type: "log", path: ctx.path, message: "from the runner" } as any);
    const token = await ctx.services.secrets.get("ECHO_TOKEN");
    const page = await ctx.services.http("https://example.test/page");
    await ctx.services.artifacts.write(ctx.runId, "out.bin", new Uint8Array([1, 2, 255]));
    const back = await ctx.services.artifacts.read(ctx.runId, "out.bin");
    let refused = "";
    try { await ctx.services.secrets.forPrincipal("pk:other"); } catch (e: any) { refused = e.message; }
    let other = "";
    try { await ctx.services.artifacts.read("another-run", "x"); } catch (e: any) { other = e.message; }
    return { hello: greet(cfg.name).repeat(cfg.times), yaml: dumpYaml({ a: 1 }), token, status: page.status, back: [...back], refused, other, runId: ctx.runId, actor: ctx.actor, pid: process.pid };
  },
});
`;
const SHARED = `export const greet = (n: string): string => "hi " + n + ";";\n`;
const BROKEN = `import { defineStep } from "strut";\nthrow new Error("broken on purpose");\nexport default defineStep({} as any);\n`;
const FAILS = `import { z, defineStep } from "strut";
export default defineStep({ type: "fails", input: z.object({}), output: z.any(), async run() { throw Object.assign(new Error("it failed in the runner"), { code: "E_STEP" }); } });
`;

describe("custom steps in the sandbox: the runner (offline, a local child)", () => {
  let dir: string;
  let steps: string;
  let cache: string;
  const programs: Program[] = [];
  let sandboxes: string[] = [];
  let failNext = false;

  /** A rule whose "sandbox" is a local child in the run's folder. */
  const sandboxFor: SandboxFor = ({ run, onFailure }) => {
    const folder = join(dir, "artifacts", run);
    sandboxes.push(run);
    const fail = failNext;
    failNext = false;
    return {
      folders: [folder],
      sockets: folder,
      start: (req) => {
        if (fail) {
          const err = new Error("no_sandbox: the daemon is down");
          onFailure?.(err);
          const p = startLocal({ ...req, cmd: "/no/such/program" });
          return p;
        }
        mkdirSync(folder, { recursive: true });
        const p = startLocal(req);
        programs.push(p);
        return p;
      },
      remove: async () => {
        for (const p of programs.splice(0)) p.kill("SIGKILL");
      },
    };
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-step-runner-"));
    steps = join(dir, "steps", "custom");
    cache = join(dir, "steps", "_definitions");
    await ensureEsmScope(steps);
    await writeFile(join(steps, "echo.ts"), ECHO);
    await writeFile(join(steps, "_shared.ts"), SHARED);
    await writeFile(join(steps, "broken.ts"), BROKEN);
    await writeFile(join(steps, "fails.ts"), FAILS);
  });
  after(async () => {
    for (const p of programs.splice(0)) p.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  });

  it("inspect: a step's definition as data, its schemas as JSON Schema, its functions named", async () => {
    const box = sandboxFor({ run: "inspect-1" });
    const runner = startRunner(box.start, box.folders[0]!, ROOT);
    const def = await runner.inspect(await hashedUrl(pathToFileURL(join(steps, "echo.ts"))));
    assert.equal(def.type, "echo");
    assert.equal(def.description, "Says what it got.");
    assert.deepEqual([def.secrets, def.effect, def.fns], [["ECHO_TOKEN"], "read", ["describe"]]);
    assert.deepEqual((def.input as any).properties, { name: { type: "string", description: "who to greet" }, times: { type: "number", default: 2 } });
    await assert.rejects(runner.inspect(await hashedUrl(pathToFileURL(join(steps, "broken.ts")))), /broken on purpose/);
    await box.remove();
  });

  it("a run: the registry's stand-in sends the config to the run's runner, which runs the step; its services go home, a few of them", async () => {
    const sandboxed = sandboxedSteps({ sandboxFor, cacheDir: cache, root: ROOT });
    const { registry } = await buildRegistry(steps, { sandboxed });
    assert.ok(registry["echo"], "echo is in the registry");
    assert.deepEqual(registry["echo"]!.input.parse({ name: "ann" }), { name: "ann", times: 2 }, "strut's copy of the schema keeps its default");
    assert.equal(registry["echo"]!.description, "Says what it got.");
    assert.equal(typeof registry["echo"]!.describe, "function");

    const fetched: string[] = [];
    sandboxes = [];
    const services = {
      http: async (url: string) => (fetched.push(url), { status: 203, ok: true, headers: {}, body: "page" }),
      secrets: { get: async (name: string) => (name === "ECHO_TOKEN" ? "tok-1" : undefined), forPrincipal: () => assert.fail("never asked") },
      artifacts: fileArtifactsCapability(join(dir, "artifacts")),
      sandboxFor,
    };
    const wf = flow("custom-in-sandbox", { input: z.any(), steps: [step("a", "echo", { name: "ann" }), step("b", "echo", { name: "bo", times: 1 })] });
    const events: any[] = [];
    const res = await runWorkflow(wf, {}, registry, { services, actor: "ann@example.com", onEvent: (e: any) => void events.push(e) } as any);
    assert.equal(res.status, "success", JSON.stringify(res.error));
    const out = (res.output as any) ?? {};
    assert.equal(out.hello, "hi bo;");
    assert.equal(out.yaml, "a: 1\n", "strut's yaml pair, beside z and defineStep");
    assert.equal(out.token, "tok-1");
    assert.equal(out.status, 203, "the run's own http");
    assert.deepEqual(out.back, [1, 2, 255], "bytes both ways");
    assert.match(out.refused, /ctx\.services\.secrets\.forPrincipal is not one a custom step reaches from its sandbox/);
    assert.match(out.other, /reaches its own run's files alone/);
    assert.deepEqual([out.runId, out.actor], [res.runId, "ann@example.com"]);
    assert.notEqual(out.pid, process.pid, "in a process of its own");
    assert.deepEqual(fetched, ["https://example.test/page", "https://example.test/page"]);
    assert.ok(events.some((e) => e.type === "log" && e.message === "from the runner"), "its events are the run's");
    assert.deepEqual(sandboxes, [res.runId], "one sandbox for the run, and one runner in it for both steps");
    assert.equal((globalThis as any).__echoImportedHere, undefined, "the step's code never ran in this process");
  });

  it("a step that throws fails its step with the runner's error", async () => {
    const { registry } = await buildRegistry(steps, { sandboxed: sandboxedSteps({ sandboxFor, cacheDir: cache, root: ROOT }) });
    const res = await runWorkflow(flow("fails", { input: z.any(), steps: [step("a", "fails", {})] }), {}, registry, { services: { sandboxFor } });
    assert.equal(res.status, "error");
    assert.match(res.error!.message, /it failed in the runner/);
  });

  it("a step that doesn't load: its import error, kept by hash; nothing is read again for files met before", async () => {
    await rm(cache, { recursive: true, force: true });
    sandboxes = [];
    const { registry, unanswered } = await buildRegistry(steps, { sandboxed: sandboxedSteps({ sandboxFor, cacheDir: cache, root: ROOT }) });
    assert.equal(registry["broken"], undefined);
    assert.match(loadErrorOf(registry, "broken")!, /broken on purpose/);
    assert.equal(unanswered, undefined, "its own code's error: building again would say the same");
    assert.equal(loadErrorOf(registry, "echo"), "it did not appear in the registry: check it imports only 'strut' and has a valid defineStep default export");
    assert.equal(sandboxes.length, 1, "one throwaway sandbox for every file met");
    assert.equal((await readdir(cache)).length, 3, "echo, fails and broken, each by its hash");

    // Another process: the definitions are on disk.
    sandboxes = [];
    const again = await buildRegistry(steps, { sandboxed: sandboxedSteps({ sandboxFor, cacheDir: cache, root: ROOT }) });
    assert.deepEqual(sandboxes, []);
    assert.ok(again.registry["echo"]);
    assert.match(loadErrorOf(again.registry, "broken")!, /broken on purpose/);

    // A helper it imports changes: another hash, read again.
    await writeFile(join(steps, "_shared.ts"), SHARED.replace("hi ", "hello "));
    const changed = await buildRegistry(steps, { sandboxed: sandboxedSteps({ sandboxFor, cacheDir: cache, root: ROOT }) });
    assert.equal(sandboxes.length, 1);
    assert.ok(changed.registry["echo"]);
    await writeFile(join(steps, "_shared.ts"), SHARED);
  });

  it("a sandbox that can't start keeps nothing: the next build tries again", async () => {
    const fresh = join(dir, "steps", "_definitions-2");
    failNext = true;
    const { registry, unanswered } = await buildRegistry(steps, { sandboxed: sandboxedSteps({ sandboxFor, cacheDir: fresh, root: ROOT }) });
    assert.equal(unanswered, true, "which a strut asks again for (createStrut `rebuildRegistry`)");
    assert.equal(registry["echo"], undefined);
    assert.match(loadErrorOf(registry, "echo")!, /no_sandbox: the daemon is down/);
    assert.deepEqual(existsSync(fresh) ? await readdir(fresh) : [], []);
    const next = await buildRegistry(steps, { sandboxed: sandboxedSteps({ sandboxFor, cacheDir: fresh, root: ROOT }) });
    assert.ok(next.registry["echo"]);
  });

  it("a run with no sandbox: no_sandbox:, and nothing runs here", async () => {
    const { registry } = await buildRegistry(steps, { sandboxed: sandboxedSteps({ sandboxFor, cacheDir: cache, root: ROOT }) });
    const res = await runWorkflow(flow("nowhere", { input: z.any(), steps: [step("a", "echo", { name: "x" })] }), {}, registry, { services: {} });
    assert.equal(res.status, "error");
    assert.match(res.error!.message, /^no_sandbox: a custom step runs in its run's sandbox/);
  });

  it("a package's step, behind its fence, is imported here as before", async () => {
    const pkgDir = join(dir, "pkg-steps");
    await ensureEsmScope(pkgDir);
    await writeFile(join(pkgDir, "tool.ts"), `import { z, defineStep } from "strut";\n(globalThis as any).__pkgImportedHere = true;\nexport default defineStep({ type: "tool", input: z.object({}), output: z.any(), async run() { return "here"; } });\n`);
    sandboxes = [];
    const { registry } = await buildRegistry(pkgDir, {
      sandboxed: sandboxedSteps({ sandboxFor, cacheDir: cache, root: ROOT }),
      fences: { tool: { package: "acme/tools", secrets: [] } },
    });
    assert.ok(registry["tool"]);
    assert.equal((globalThis as any).__pkgImportedHere, true);
    assert.deepEqual(sandboxes, [], "nothing to read in a sandbox");
  });
});
