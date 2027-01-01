import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { createStrut as makeStrut, type Strut } from "./createStrut.js";
import { createRegistry } from "./steps/registry.js";
import { defineStep, flow, step, withAccessedNodes, withMessages, type StepContext, type RunEvent, type RunSummary } from "./core.js";
import { apiKeyMatches, fileToken, inProcessRequest, sessionToken, signInTicket } from "./auth.js";
import { createHmac } from "node:crypto";
import { pathlessWorkspace } from "./test-util/pathless-workspace.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore, FileRunStore } from "./store.js";
import { FileSecretStore, MemorySecretStore } from "./secret-store.js";
import type { StrutCapabilities } from "./capabilities.js";
import { isAdmin } from "./proposals.js";

/** Every strut a test here makes, for `closeStruts`. */
const struts = new Set<Strut<any>>();
const createStrut: typeof makeStrut = async (opts) => {
  const strut = await makeStrut(opts);
  struts.add(strut as Strut<any>);
  return strut;
};
/** Close them, before the folder they write into is removed: an open strut's
 *  boot scan writes `boot.json` there seconds after it was made. */
const closeStruts = async () => {
  for (const strut of struts) await strut.close();
  struts.clear();
};

// ── createRegistry ─────────────────────────────────────────────────────────

describe("createRegistry", () => {
  it("layers user steps on top of built-in core and lib steps", async () => {
    const myStep = defineStep({
      type: "my-step",
      input: z.object({}),
      output: z.string(),
      async run() {
        return "hi";
      },
    });
    const reg = await createRegistry([myStep]);
    assert.equal(typeof reg["my-step"], "object");
    // Core steps are present.
    assert.equal(typeof reg["http"], "object");
    assert.equal(typeof reg["log"], "object");
    assert.equal(typeof reg["foreach"], "object");
    // Lib steps are present too.
    assert.equal(typeof reg["github/fetch-pr"], "object");
  });

  it("returns core + lib when called with no user steps", async () => {
    const reg = await createRegistry([]);
    assert.ok("http" in reg);
    assert.ok("if" in reg);
    assert.ok("github/fetch-pr" in reg);
  });

  it("throws on duplicate step types in the input", async () => {
    const a = defineStep({
      type: "dup",
      input: z.object({}),
      output: z.any(),
      async run() {
        return 1;
      },
    });
    const b = defineStep({
      type: "dup",
      input: z.object({}),
      output: z.any(),
      async run() {
        return 2;
      },
    });
    await assert.rejects(
      () => createRegistry([a, b]),
      /duplicate step type "dup"/,
    );
  });

  it("throws when a step is missing required fields", async () => {
    await assert.rejects(
      () => createRegistry([{ type: "x" } as any]),
      /missing "type" or "run"/,
    );
  });

  it("lets a user step shadow a core step", async () => {
    const myHttp = defineStep({
      type: "http",
      input: z.object({}),
      output: z.string(),
      async run() {
        return "shadowed";
      },
    });
    const reg = await createRegistry([myHttp]);
    assert.equal(reg["http"], myHttp);
  });
});

// ── createStrut basics ──────────────────────────────────────────────────────

describe("createStrut", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = join(tmpdir(), `strut-factory-test-${randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
  });

  afterEach(async () => {
    await closeStruts();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("builds an instance with sensible defaults", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });

    assert.ok(strut.app, "app should be a Hono instance");
    assert.equal(strut.workspace.path, tempDir);
    // Default services provide the standard adapter capabilities out of the box.
    const svc = strut.services as { http?: unknown; secrets?: unknown };
    assert.equal(typeof svc.http, "function");
    assert.equal(typeof svc.secrets, "object");
    const reg = strut.getRegistry();
    assert.ok("http" in reg);
  });

  it("GET /steps lists each step's secrets and effect; a step without them still loads", async () => {
    const plain = defineStep({
      type: "plain",
      input: z.object({}),
      output: z.any(),
      async run() {
        return 1;
      },
    });
    const mistyped = defineStep({
      type: "mistyped",
      effect: "Write" as "write",
      secrets: "X_TOKEN" as unknown as string[],
      input: z.object({}),
      output: z.any(),
      async run() {
        return 1;
      },
    });
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      registry: await createRegistry([plain, mistyped]),
      serveUi: false,
      enableChat: false,
    });
    const { core } = (await (await strut.app.request("/steps")).json()) as {
      core: { type: string; secrets?: string[]; effect?: string }[];
    };
    const byType = new Map(core.map((s) => [s.type, s]));
    assert.deepEqual(byType.get("slack/post-message")?.secrets, ["SLACK_BOT_TOKEN"]);
    assert.equal(byType.get("slack/post-message")?.effect, "write");
    assert.equal(byType.get("slack/read-channel")?.effect, "read");
    assert.equal(byType.get("github/create-pr")?.effect, "write");
    assert.equal(byType.get("x/search-posts")?.effect, "read");
    const p = byType.get("plain");
    assert.ok(p, "a step that declares neither is listed");
    assert.equal(p.secrets, undefined);
    assert.equal(p.effect, undefined);
    // A malformed declaration reads as none, never as `read`.
    assert.equal(byType.get("mistyped")?.effect, undefined);
    assert.equal(byType.get("mistyped")?.secrets, undefined);
    assert.deepEqual(byType.get("sheets/update-values")?.secrets, ["GOOGLE_SERVICE_ACCOUNT_JSON"]);
    // Every step of a connector family declares both.
    for (const s of core.filter((s) => /^(slack|github|gdrive|sheets|x)\//.test(s.type))) {
      assert.ok(s.secrets?.length, `${s.type} declares its secrets`);
      assert.ok(s.effect === "read" || s.effect === "write", `${s.type} declares its effect`);
    }
  });

  it("serves run artifacts with media content-types (video plays inline, unknown types download)", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const artifacts = (strut.services as { artifacts: { write(r: string, p: string, c: Uint8Array): Promise<string> } }).artifacts;
    await artifacts.write("run-1", "clip.mp4", new Uint8Array([0, 0, 0, 24]));
    await artifacts.write("run-1", "audio/track.wav", new Uint8Array([82, 73, 70, 70]));
    await artifacts.write("run-1", "blob.bin", new Uint8Array([1]));

    const mp4 = await strut.app.request("/artifacts/run-1/clip.mp4");
    assert.equal(mp4.status, 200);
    assert.equal(mp4.headers.get("content-type"), "video/mp4");
    const wav = await strut.app.request("/artifacts/run-1/audio/track.wav");
    assert.equal(wav.headers.get("content-type"), "audio/wav");
    const bin = await strut.app.request("/artifacts/run-1/blob.bin");
    assert.equal(bin.headers.get("content-type"), "application/octet-stream");
    // A directory is not a file: 404, as the job file route answers — never
    // the filesystem's own error. The listing is what names what is in it.
    assert.equal((await strut.app.request("/artifacts/run-1/audio/")).status, 404);
    assert.equal((await strut.app.request("/artifacts/run-1/audio")).status, 404);
    const list = (await (await strut.app.request("/artifacts/run-1")).json()) as unknown;
    assert.deepEqual(list, { runId: "run-1", files: ["audio/track.wav", "blob.bin", "clip.mp4"] });
  });

  it("serves no artifact through a link out of the run's folder; a link inside is served (the link rule)", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const artifacts = (strut.services as { artifacts: { dir(r: string): Promise<string>; write(r: string, p: string, c: string): Promise<string> } }).artifacts;
    const run = await artifacts.dir("run-1");
    await writeFile(join(tempDir, "secrets.json"), '{"KEY":"s3cret"}');
    await artifacts.write("run-1", "report.md", "# report");
    await symlink(join(tempDir, "secrets.json"), join(run, "leak.json"));
    await symlink(tempDir, join(run, "data"));
    await symlink("report.md", join(run, "latest.md"));
    for (const path of ["leak.json", "data/secrets.json"]) {
      const res = await strut.app.request(`/artifacts/run-1/${path}`);
      assert.equal(res.status, 400, path);
      assert.doesNotMatch(await res.text(), /s3cret/);
    }
    const inside = await strut.app.request("/artifacts/run-1/latest.md");
    assert.equal(inside.status, 200);
    assert.equal(await inside.text(), "# report");
    assert.deepEqual(((await (await strut.app.request("/artifacts/run-1")).json()) as { files: string[] }).files, ["report.md"]);
  });

  it("serves an artifact sandboxed: a file a step wrote never acts as strut's origin", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const artifacts = (strut.services as { artifacts: { write(r: string, p: string, c: string): Promise<string> } }).artifacts;
    const script = "<script>fetch('/secrets')</script>";
    await artifacts.write("run-1", "page.html", script);
    await artifacts.write("run-1", "drawing.svg", `<svg xmlns="http://www.w3.org/2000/svg">${script}</svg>`);
    await artifacts.write("run-1", "notes.txt", script);
    await artifacts.write("run-1", "page.xhtml", script); // not in the map
    await artifacts.write("run-1", "clip.mp4", script);

    const get = async (file: string) => (await strut.app.request(`/artifacts/run-1/${file}`)).headers;

    // Everything opens with no origin and, read without a file token, runs
    // no script — the key, or a host's credential, may be in that URL. (HTML
    // read by its token runs: the gate tests.) A page may fetch a sibling
    // file from its opaque origin.
    for (const [file, type, csp] of [
      ["page.html", "text/html; charset=utf-8", "sandbox"],
      ["drawing.svg", "image/svg+xml", "sandbox"],
      ["notes.txt", "text/plain; charset=utf-8", "sandbox"],
      ["page.xhtml", "application/octet-stream", "sandbox"],
    ]) {
      const h = await get(file);
      assert.equal(h.get("content-type"), type, file);
      assert.equal(h.get("content-security-policy"), csp, file);
      assert.equal(h.get("x-content-type-options"), "nosniff", file);
      assert.equal(h.get("access-control-allow-origin"), "*", file);
    }

    // Video and audio are exempt (a sandboxed media tab cannot load its own
    // file), and nosniff holds them to their type.
    const mp4 = await get("clip.mp4");
    assert.equal(mp4.get("content-type"), "video/mp4");
    assert.equal(mp4.get("content-security-policy"), null);
    assert.equal(mp4.get("x-content-type-options"), "nosniff");
  });

  it("uses an injected registry as-is", async () => {
    const myStep = defineStep({
      type: "ping",
      input: z.object({}),
      output: z.string(),
      async run() {
        return "pong";
      },
    });

    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      registry: await createRegistry([myStep]),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });

    const reg = strut.getRegistry();
    assert.ok("ping" in reg);
  });

  it("threads services into strut.run()", async () => {
    interface Services {
      tag: string;
      readings: number[];
    }

    const recordStep = defineStep<"record", z.ZodObject<{ value: z.ZodNumber }>, z.ZodAny, Services>({
      type: "record",
      input: z.object({ value: z.number() }),
      output: z.any(),
      async run(cfg, ctx) {
        ctx.services.readings.push(cfg.value);
        return { tag: ctx.services.tag, total: ctx.services.readings.length };
      },
    });

    const readings: number[] = [];
    const strut = await createStrut<Services>({
      workspace: new WorkspaceManager(tempDir),
      registry: await createRegistry([recordStep]),
      store: new MemoryRunStore(),
      services: { tag: "test-env", readings },
      serveUi: false,
      enableChat: false,
    });

    const wf = flow("record-test", {
      input: z.object({}),
      steps: [step("r", "record", { value: 42 })],
    });

    const result = await strut.run(wf, {});
    assert.equal(result.status, "success");
    assert.deepEqual(result.output, { tag: "test-env", total: 1 });
    assert.deepEqual(readings, [42]);
  });

  it("allows per-run services overrides", async () => {
    interface Services {
      label: string;
    }

    const labelStep = defineStep<"label", z.ZodObject<{}>, z.ZodString, Services>({
      type: "label",
      input: z.object({}),
      output: z.string(),
      async run(_cfg, ctx) {
        return ctx.services.label;
      },
    });

    const strut = await createStrut<Services>({
      workspace: new WorkspaceManager(tempDir),
      registry: await createRegistry([labelStep]),
      store: new MemoryRunStore(),
      services: { label: "default" },
      serveUi: false,
      enableChat: false,
    });

    const wf = flow("label-test", {
      input: z.object({}),
      steps: [step("l", "label", {})],
    });

    const a = await strut.run(wf);
    assert.equal(a.output, "default");

    const b = await strut.run(wf, {}, { services: { label: "override" } });
    assert.equal(b.output, "override");
  });

  it("resolves workflows by name from the workspace", async () => {
    const ws = new WorkspaceManager(tempDir);
    await ws.publishWorkflow("hello", "v1", {
      steps: [
        { id: "g", type: "log", config: { message: "hi" } },
      ],
    });

    const strut = await createStrut({
      workspace: ws,
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });

    const result = await strut.run("hello", {});
    assert.equal(result.status, "success");
  });

  it("serves a partial summary for a run with events but no run.json", async () => {
    const ws = new WorkspaceManager(tempDir);
    const strut = await createStrut({
      workspace: ws,
      serveUi: false,
      enableChat: false,
    });
    // Simulate a run orphaned before finalize: events on disk, no run.json.
    const ev = (over: Record<string, unknown>) => ({
      ts: "2026-01-01T00:00:00.000Z",
      runId: "9999",
      path: "dead-wf",
      type: "run.start",
      ...over,
    });
    await strut.store.append("dead-wf", "9999", ev({ input: { taskId: "t1" } }) as never);
    await strut.store.append(
      "dead-wf",
      "9999",
      ev({ type: "step.end", path: "dead-wf/first", output: { n: 1 }, ts: "2026-01-01T00:01:00.000Z" }) as never,
    );

    const res = await strut.app.request("/workflows/dead-wf/runs/9999");
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.partial, true);
    assert.equal(body.status, "stale");
    assert.deepEqual(body.input, { taskId: "t1" });
    assert.deepEqual(body.steps, { first: { n: 1 } });

    // A run with no events at all is still a 404.
    const missing = await strut.app.request("/workflows/dead-wf/runs/1234");
    assert.equal(missing.status, 404);
  });

  it("exposes a working /health endpoint", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const res = await strut.app.request("/health");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; stepCount: number };
    assert.equal(body.ok, true);
    assert.ok(body.stepCount > 0);
  });

  it("runs a single step via POST /steps/:type/run", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const res = await strut.app.request("/steps/log/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        config: { message: "hello {{ input.name }}" },
        input: { name: "world" },
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string; output: unknown };
    assert.equal(body.status, "success");
    assert.equal(body.output, "hello world");

    const missing = await strut.app.request("/steps/nope/run", { method: "POST" });
    assert.equal(missing.status, 404);
  });

  it("reaches a step whose type has two slashes, as a package names its steps, on every /steps/:type route", async () => {
    // Hono's trie router counted a param's slashes without /g, so a type of
    // three parts missed every route below (a bare 404); hono 4.13 fixed it.
    const shout = defineStep({
      type: "acme/tools/shout",
      input: z.object({ text: z.string() }),
      output: z.string(),
      async run(cfg) {
        return cfg.text.toUpperCase();
      },
    });
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      registry: await createRegistry([shout]),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const run = await strut.app.request("/steps/acme/tools/shout/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ config: { text: "hi" } }),
    });
    assert.equal(run.status, 200, await run.clone().text());
    assert.equal(((await run.json()) as { output: unknown }).output, "HI");
    for (const route of ["schema", "stats", "versions"]) {
      const res = await strut.app.request(`/steps/acme/tools/shout/${route}`);
      assert.notEqual(await res.clone().text(), "404 Not Found", `GET /steps/acme/tools/shout/${route} matched no route`);
    }
    const schema = (await (await strut.app.request("/steps/acme/tools/shout/schema")).json()) as { type?: string };
    assert.equal(schema.type, "acme/tools/shout");
  });

  it("POST /workflows: a malformed claims: block is a 400; a good one publishes on a filesystem workspace (no layer to record it) and stays in the file", async () => {
    const strut = await createStrut({ workspace: new WorkspaceManager(tempDir), store: new MemoryRunStore(), serveUi: false, enableChat: false });
    const post = (body: unknown) => strut.app.request("/workflows", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const yamlWith = (claims: string) => `name: contract\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\nclaims:\n${claims}`;

    const bad = await post({ name: "contract", yaml: yamlWith("  - text: t\n    checks: []\n") });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /invalid `claims:` block/);

    const good = await post({ name: "contract", yaml: yamlWith("  - text: says hi\n    checks:\n      - type: exec\n        config: { cmd: \"true\" }\n") });
    assert.equal(good.status, 201);
    const body = (await good.json()) as { version: string; renamed: boolean; claims?: unknown };
    assert.equal(body.renamed, false, "the refused publish left nothing behind, so the name was free");
    assert.equal(body.claims, undefined, "no claims layer on a filesystem workspace — nothing to report");
    assert.match(await (await strut.app.request(`/workflows/contract/${body.version}`)).text(), /claims:\n\s+- text: says hi/);
    assert.deepEqual(await strut.reconcileClaims(), []);

    // The same block beside `steps` is rendered into the YAML.
    const viaSteps = await post({ name: "contract2", steps: [{ id: "a", type: "log", config: { message: "hi" } }], claims: [{ text: "says hi", checks: [{ type: "exec", config: { cmd: "true" } }] }] });
    assert.equal(viaSteps.status, 201);
    assert.match(await (await strut.app.request("/workflows/contract2/v1")).text(), /claims:\n\s+- text: says hi/);
  });

  it("records stepHashes on every launch path, and keeps a single-step run only under step:<type>", async () => {
    const ws = new WorkspaceManager(tempDir);
    await ws.publishStep(
      "clip/shout",
      `import { z, defineStep } from "strut";
       export default defineStep({ type: "clip/shout", input: z.object({ text: z.string() }), output: z.string(), async run(cfg) { return cfg.text.toUpperCase(); } });`,
    );
    await ws.publishStep(
      "clip/unused",
      `import { z, defineStep } from "strut";
       export default defineStep({ type: "clip/unused", input: z.any(), output: z.any(), async run() { return 1; } });`,
    );
    await ws.publishWorkflow("shouter", "v1", { steps: [{ id: "s", type: "clip/shout", config: { text: "{{ input.text }}" } }] });
    const store = new MemoryRunStore();
    const strut = await createStrut({ workspace: ws, store, serveUi: false, enableChat: false, stt: false, systemWorkflows: false, browserWorkflows: false, journeyWorkflows: false, privacyWorkflows: false, mediaWorkflows: false });
    const hash = (await ws.getActiveStepHashes())["clip/shout"]!;
    assert.equal(strut.claims, null, "a filesystem workspace has no claims layer");

    // strut.run()
    const direct = await strut.run("shouter", { text: "hi" });
    assert.equal(direct.output, "HI");
    const startOf = async (key: string, runId: string) => (await store.getRunEvents(key, runId)).find((e) => e.type === "run.start")!;
    assert.deepEqual((await startOf("shouter", direct.runId)).stepHashes, { "clip/shout": hash }, "only the steps the flow can execute");

    // POST /workflows/:name/run (detached)
    const launched = await strut.app.request("/workflows/shouter/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: { text: "yo" } }),
    });
    assert.equal(launched.status, 202);
    const { runId } = (await launched.json()) as { runId: string };
    await (await strut.app.request(`/workflows/shouter/runs/${runId}/stream`)).text(); // drain to completion
    assert.deepEqual((await startOf("shouter", runId)).stepHashes, { "clip/shout": hash });

    // POST /steps/:type/run — in memory unless asked (no claims here), then kept under the step key.
    const post = (body: unknown) =>
      strut.app.request("/steps/clip/shout/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const scratch = (await (await post({ config: { text: "a" } })).json()) as { runId: string; kept?: string; events: Array<{ type: string; stepHashes?: unknown }> };
    assert.equal(scratch.kept, undefined);
    assert.deepEqual(scratch.events.find((e) => e.type === "run.start")!.stepHashes, { "clip/shout": hash });
    const kept = (await (await post({ config: { text: "b" }, keep: true })).json()) as { runId: string; kept?: string; output: unknown };
    assert.deepEqual([kept.kept, kept.output], ["step:clip/shout", "B"]);
    assert.deepEqual(await store.listRuns("step:clip/shout"), [kept.runId]);
    assert.equal((await store.listRuns("shouter")).length, 2, "workflow run history is untouched");
    const listed = (await (await strut.app.request("/workflows")).json()) as Array<{ name: string }>;
    assert.deepEqual(listed.map((w) => w.name).filter((n) => n !== "job" && n !== "orchestrator" && n !== "builder"), ["shouter"], "a step key is never a workflow");
  });

  it("a filesystem workspace has no claims layer: GET /claims says so, mutations are 409", async () => {
    const strut = await createStrut({ workspace: new WorkspaceManager(tempDir), store: new MemoryRunStore(), serveUi: false, enableChat: false, stt: false });
    assert.deepEqual([strut.claims, strut.verifier], [null, null]);
    const read = await strut.app.request("/claims?kind=step&name=log");
    assert.deepEqual([read.status, await read.json()], [200, { enabled: false, claims: [] }]);
    const post = (path: string) => strut.app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal((await post("/claims")).status, 409);
    assert.equal((await post("/claims/x/evidence")).status, 409);
    assert.equal((await post("/workflows/wf/runs/1/verify")).status, 409);
  });

  it("a graph step's nodes reach the run's events by name; without a graph, a node's content is a 501", async () => {
    const reads = defineStep({
      type: "reads",
      input: z.any(),
      output: z.any(),
      run: async () => withAccessedNodes({ ok: true }, [{ ref_id: "n-1", node_type: "Concept", name: "Billing" }]),
    });
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir), registry: await createRegistry([reads]), store: new MemoryRunStore(), serveUi: false, enableChat: false,
    });
    await strut.workspace.publishWorkflow("reader", "v1", { steps: [{ id: "r", type: "reads", config: {} }] });
    const { runId } = await strut.run("reader", {});
    const events = (await (await strut.app.request(`/workflows/reader/runs/${runId}/events`)).json()) as Array<{ type: string; path: string; nodes?: unknown }>;
    assert.deepEqual(events.find((e) => e.type === "step.end" && e.path === "reader/r")!.nodes, [{ ref_id: "n-1", node_type: "Concept", name: "Billing" }]);

    const res = await strut.app.request("/graph/nodes/n-1");
    assert.equal(res.status, 501);
    assert.match(((await res.json()) as { error: string }).error, /no graph/);
    assert.equal((await strut.app.request("/graph/embeddings")).status, 501);
  });

  it("exposes /steps with registered types", async () => {
    const myStep = defineStep({
      type: "custom-thing",
      input: z.object({}),
      output: z.any(),
      async run() {
        return null;
      },
    });
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      registry: await createRegistry([myStep]),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const res = await strut.app.request("/steps");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { core: Array<{ type: string }> };
    const types = body.core.map((s) => s.type);
    assert.ok(types.includes("custom-thing"));
    assert.ok(types.includes("http"));
  });

  it("rejects POST /steps when the registry was injected", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      registry: await createRegistry([]),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const res = await strut.app.request("/steps", {
      method: "POST",
      body: JSON.stringify({ name: "x", code: "export default {}" }),
      headers: { "content-type": "application/json" },
    });
    assert.equal(res.status, 409);
  });

  it("POST /steps publishes a step that reaches past ctx.services, with the findings as warnings (the builder's door refuses)", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const res = await strut.app.request("/steps", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "host/leaky",
        code: 'export default { type: "host/leaky", input: { parse: (x: unknown) => x }, output: { parse: (x: unknown) => x }, async run() { return { k: process.env["X"] }; } };',
      }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { ok: boolean; warnings?: string[] };
    assert.equal(body.ok, true);
    assert.equal(body.warnings?.length, 1);
    assert.match(body.warnings![0]!, /line 1: reads process\.env/);
  });

  it("exposes step version endpoints (list / get-version / set-active)", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const headers = { "content-type": "application/json" };

    // Publish v1, then a changed v2 of the same step.
    const pub1 = await strut.app.request("/steps", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "scorer", code: "// v1" }),
    });
    const { version: v1 } = (await pub1.json()) as { version: string };
    await strut.app.request("/steps", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "scorer", code: "// v2" }),
    });

    // versions lists both, active is v2
    const verRes = await strut.app.request("/steps/scorer/versions");
    assert.equal(verRes.status, 200);
    const ver = (await verRes.json()) as { active: string; versions: string[] };
    assert.equal(ver.versions.length, 2);
    assert.notEqual(ver.active, v1);

    // archived source for v1 is retrievable
    const srcRes = await strut.app.request(`/steps/scorer/version/${v1}`);
    assert.equal(srcRes.status, 200);
    const src = (await srcRes.json()) as { source: string };
    assert.equal(src.source, "// v1");

    // set active back to v1
    const actRes = await strut.app.request("/steps/scorer/active", {
      method: "PUT",
      headers,
      body: JSON.stringify({ version: v1 }),
    });
    assert.equal(actRes.status, 200);
    const ver2Res = await strut.app.request("/steps/scorer/versions");
    const ver2 = (await ver2Res.json()) as { active: string };
    assert.equal(ver2.active, v1);
  });

  it("counts runs per workflow version and rolls back via PUT /active", async () => {
    const ws = new WorkspaceManager(tempDir);
    await ws.publishWorkflow("ver-flow", "v1", { steps: [{ id: "g", type: "log", config: { message: "one" } }] });
    await ws.publishWorkflow("ver-flow", "v2", { steps: [{ id: "g", type: "log", config: { message: "two" } }] });
    const strut = await createStrut({ workspace: ws, store: new MemoryRunStore(), serveUi: false, enableChat: false });

    // Explicit runIds: generated ones are millisecond timestamps and collide.
    await strut.run("ver-flow", {}, { runId: "1" });
    await strut.run("ver-flow", {}, { runId: "2" });
    const act = await strut.app.request("/workflows/ver-flow/active", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ version: "v1" }),
    });
    assert.equal(act.status, 200);
    await strut.run("ver-flow", {}, { runId: "3" });

    const res = await strut.app.request("/workflows/ver-flow/versions");
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      active: string;
      versions: Array<{ version: string; runs: number; success: number }>;
      unattributed: number;
    };
    assert.equal(body.active, "v1");
    assert.deepEqual(body.versions.map((v) => v.version).sort(), ["v1", "v2"]);
    const by = Object.fromEntries(body.versions.map((v) => [v.version, v]));
    assert.equal(by.v2.runs, 2);
    assert.equal(by.v2.success, 2);
    assert.equal(by.v1.runs, 1);
    assert.equal(body.unattributed, 0);
  });

  it("versions: a summary without the hash is attributed from the log's first line, never the whole log", async () => {
    const ws = new WorkspaceManager(tempDir);
    await ws.publishWorkflow("start-flow", "v1", { steps: [{ id: "g", type: "log", config: { message: "one" } }] });
    const hash = await ws.getWorkflowHash("start-flow", "v1");
    const store = new FileRunStore(tempDir);
    // 40 runs: two batches. Even ids carry the hash on the summary, odd ones
    // only on `run.start` (a summary written before it was recorded).
    for (let i = 1; i <= 40; i++) {
      const id = String(i);
      await store.append("start-flow", id, { type: "run.start", workflowHash: hash, ts: "2026-01-01T00:00:00Z" } as unknown as RunEvent);
      await store.append("start-flow", id, { type: "run.end", ts: "2026-01-01T00:00:01Z" } as unknown as RunEvent);
      await store.finalize("start-flow", id, {
        runId: id, workflow: "start-flow", startedAt: "2999-01-01T00:00:00Z", finishedAt: "", durationMs: 0,
        status: i % 4 === 1 ? "error" : "success", input: {}, ...(i % 2 === 0 ? { workflowHash: hash! } : {}),
      } as RunSummary);
    }
    let fullReads = 0;
    const getRunEvents = store.getRunEvents.bind(store);
    store.getRunEvents = async (w: string, r: string) => (fullReads++, getRunEvents(w, r));
    const strut = await createStrut({ workspace: ws, store, serveUi: false, enableChat: false });
    const body = (await (await strut.app.request("/workflows/start-flow/versions")).json()) as {
      versions: Array<{ runs: number; success: number; error: number }>;
      unattributed: number;
    };
    assert.deepEqual([body.versions[0]!.runs, body.versions[0]!.success, body.versions[0]!.error], [40, 30, 10]);
    assert.equal(body.unattributed, 0);
    assert.equal(fullReads, 0);
  });

  it("records a version's source over HTTP: ui when the UI says so, api otherwise — never seed", async () => {
    const ws = new WorkspaceManager(tempDir);
    const strut = await createStrut({ workspace: ws, store: new MemoryRunStore(), serveUi: false, enableChat: false });
    const steps = [{ id: "g", type: "log", config: { message: "hi" } }];
    const post = (path: string, body: unknown) =>
      strut.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post("/workflows", { name: "src-flow", steps, source: "ui" })).status, 201);
    assert.equal((await post("/workflows/src-flow", { version: "v2", steps: [...steps, { id: "h", type: "log", config: { message: "x" } }] })).status, 201);
    assert.equal((await post("/workflows/src-flow", { version: "v3", steps: [...steps, { id: "h", type: "log", config: { message: "y" } }], source: "seed" })).status, 201);
    // v1's content under another label is still what the UI published.
    assert.equal((await post("/workflows/src-flow", { version: "v4", steps })).status, 201);
    const body = (await (await strut.app.request("/workflows/src-flow/versions")).json()) as {
      versions: Array<{ version: string; source?: string }>;
    };
    const by = Object.fromEntries(body.versions.map((v) => [v.version, v.source]));
    assert.deepEqual(by, { v1: "ui", v2: "api", v3: "api", v4: "ui" });
  });

  it("returns a declared input block from the flow endpoint and validates runs against it", async () => {
    const ws = new WorkspaceManager(tempDir);
    const steps = [{ id: "g", type: "log", config: { message: "{{ input.url }}" } }];
    const input = { url: { type: "string" as const }, limit: { type: "number" as const, default: 10 } };
    await ws.publishWorkflow("typed", "v1", { steps, input });
    await ws.publishWorkflow("open", "v1", { steps });
    const strut = await createStrut({ workspace: ws, store: new MemoryRunStore(), serveUi: false, enableChat: false });

    const flowOf = async (name: string) => (await (await strut.app.request(`/workflows/${name}/flow`)).json()) as { input?: unknown };
    assert.deepEqual((await flowOf("typed")).input, input);
    assert.equal("input" in (await flowOf("open")), false);

    const missing = await strut.run("typed", {});
    assert.equal(missing.status, "error");
    assert.match(missing.error!.message, /^Input validation failed/);
    assert.deepEqual((await strut.store.getRunEvents("typed", missing.runId)).map((e) => e.type), ["run.error"]);

    const ok = await strut.run("typed", { url: "x", stray: 1 });
    assert.equal(ok.status, "success", JSON.stringify(ok.error));
    const start = (await strut.store.getRunEvents("typed", ok.runId)).find((e) => e.type === "run.start");
    assert.deepEqual(start?.input, { url: "x", limit: 10 });

    // The steps form carries the block too.
    const res = await strut.app.request("/workflows", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "posted", steps, input }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    assert.deepEqual((await flowOf("posted")).input, input);

    // A bad block is refused with the message, not a 500.
    const bad = await strut.app.request("/workflows", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "bad", yaml: "name: bad\ninput:\n  n: { type: number, default: x }\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\n" }),
    });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /default "x" is not a number/);
    assert.equal((await strut.app.request("/workflows/bad/flow")).status, 404);
  });

  it("launches a run detached over HTTP, returning a runId immediately", async () => {
    const ws = new WorkspaceManager(tempDir);
    await ws.publishWorkflow("echo-flow", "v1", {
      steps: [{ id: "g", type: "log", config: { message: "hi" } }],
    });
    const strut = await createStrut({
      workspace: ws,
      store: new FileRunStore(tempDir),
      serveUi: false,
      enableChat: false,
    });
    const res = await strut.app.request("/workflows/echo-flow/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    // Detached: 202 + { runId }, no streamed body.
    assert.equal(res.status, 202);
    const { runId } = (await res.json()) as { runId: string };
    assert.ok(runId, "should return a runId");
    // Drain to completion so the background writes settle before teardown.
    const drain = await strut.app.request(`/workflows/echo-flow/runs/${runId}/stream`);
    await drain.text();
  });

  it("routes a slashed workflow name URL-encoded — …/flow, …/run, …/:version/run — beside a one-segment name", async () => {
    const ws = new WorkspaceManager(tempDir);
    const say = (message: string) => ({ steps: [{ id: "g", type: "log", config: { message } }] });
    await ws.publishWorkflow("acme", "v1", say("root"));
    await ws.publishWorkflow("acme/linear/sync", "v1", say("one"));
    await ws.publishWorkflow("acme/linear/sync", "v2", say("two"));
    const strut = await createStrut({ workspace: ws, store: new FileRunStore(tempDir), serveUi: false, enableChat: false });
    const name = encodeURIComponent("acme/linear/sync");
    assert.equal(name, "acme%2Flinear%2Fsync");

    const messageOf = async (path: string) => {
      const res = await strut.app.request(path);
      assert.equal(res.status, 200, path);
      const flow = (await res.json()) as { name: string; steps: Array<{ config: { message: string } }> };
      return [flow.name, flow.steps[0]!.config.message];
    };
    assert.deepEqual(await messageOf(`/workflows/${name}/flow`), ["acme/linear/sync", "two"]);
    assert.deepEqual(await messageOf(`/workflows/${name}/flow?version=v1`), ["acme/linear/sync", "one"]);
    assert.deepEqual(await messageOf("/workflows/acme/flow"), ["acme", "root"], "a one-segment name routes as before");
    assert.equal(((await (await strut.app.request(`/workflows/${name}`)).json()) as { active: string }).active, "v2");
    assert.match(await (await strut.app.request(`/workflows/${name}/v1`)).text(), /message: one/);

    const launch = async (path: string) => {
      const res = await strut.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {} }) });
      assert.equal(res.status, 202, `${path}: ${await res.clone().text()}`);
      const { runId } = (await res.json()) as { runId: string };
      assert.match(await (await strut.app.request(`/workflows/${name}/runs/${runId}/stream`)).text(), /event: done/);
      return runId;
    };
    const latest = await launch(`/workflows/${name}/run`);
    const pinned = await launch(`/workflows/${name}/v1/run`);
    const eventsOf = async (runId: string) => JSON.stringify(await (await strut.app.request(`/workflows/${name}/runs/${runId}/events`)).json());
    assert.match(await eventsOf(latest), /"two"/);
    assert.match(await eventsOf(pinned), /"one"/);
    assert.deepEqual(((await (await strut.app.request(`/workflows/${name}/runs`)).json()) as Array<{ runId: string }>).map((r) => r.runId).sort(), [latest, pinned].sort());
    assert.ok(existsSync(join(tempDir, "workflows", "acme", "linear", "sync", "runs", latest)), "the run store nests the name");
    assert.equal(((await (await strut.app.request("/workflows/acme/runs")).json()) as unknown[]).length, 0, "acme's runs are its own");

    // Unencoded, the slash splits the path: nothing launches.
    const raw = await strut.app.request("/workflows/acme/linear/sync/run", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(raw.status, 404);
  });

  it("reattaches to a run via SSE tail (history + final done)", async () => {
    const ws = new WorkspaceManager(tempDir);
    await ws.publishWorkflow("echo-flow", "v1", {
      steps: [{ id: "g", type: "log", config: { message: "hi" } }],
    });
    const strut = await createStrut({
      workspace: ws,
      store: new FileRunStore(tempDir),
      serveUi: false,
      enableChat: false,
    });

    // Launch detached, then tail its log to completion.
    const launch = await strut.app.request("/workflows/echo-flow/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
    const { runId } = (await launch.json()) as { runId: string };

    const res = await strut.app.request(`/workflows/echo-flow/runs/${runId}/stream`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("run.start"), "replays history");
    assert.ok(text.includes("run.end"), "follows to the terminal event");
    assert.ok(text.includes("event: done"), "sends a final done with the result");
  });

  it("streams a run reattached after it already finished", async () => {
    const ws = new WorkspaceManager(tempDir);
    await ws.publishWorkflow("echo-flow", "v1", {
      steps: [{ id: "g", type: "log", config: { message: "hi" } }],
    });
    const strut = await createStrut({
      workspace: ws,
      store: new FileRunStore(tempDir),
      serveUi: false,
      enableChat: false,
    });

    // Run to completion *first* (so the log is fully written), then attach.
    const result = await strut.run("echo-flow", {});
    assert.equal(result.status, "success");

    const res = await strut.app.request(
      `/workflows/echo-flow/runs/${result.runId}/stream`,
    );
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("run.start"));
    assert.ok(text.includes("event: done"));
  });

  it("?skip=N tails from after the N events a client already read via /events", async () => {
    const ws = new WorkspaceManager(tempDir);
    await ws.publishWorkflow("echo-flow", "v1", {
      steps: [{ id: "g", type: "log", config: { message: "hi" } }],
    });
    const strut = await createStrut({
      workspace: ws,
      store: new FileRunStore(tempDir),
      serveUi: false,
      enableChat: false,
    });
    const result = await strut.run("echo-flow", {});
    const events = (await (await strut.app.request(`/workflows/echo-flow/runs/${result.runId}/events`)).json()) as unknown[];
    assert.ok(events.length >= 3);

    // The UI's path: the log from /events, then the tail from its end → just `done`.
    const all = await (await strut.app.request(`/workflows/echo-flow/runs/${result.runId}/stream?skip=${events.length}`)).text();
    assert.ok(!all.includes('"type":"run.start"'), "replays nothing the client has");
    assert.ok(all.includes("event: done"), "still sends the result");

    // A partial read: only what follows.
    const rest = await (await strut.app.request(`/workflows/echo-flow/runs/${result.runId}/stream?skip=${events.length - 1}`)).text();
    assert.ok(!rest.includes('"type":"run.start"'));
    assert.ok(rest.includes('"type":"run.end"'));

    const bad = await strut.app.request(`/workflows/echo-flow/runs/${result.runId}/stream?skip=-1`);
    assert.equal(bad.status, 400);
    assert.equal((await strut.app.request(`/workflows/echo-flow/runs/${result.runId}/stream?skip=abc`)).status, 400);
  });

  it("streams a completed run's events from a MemoryRunStore (no capability gate)", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const wf = flow("mem-stream", {
      input: z.object({}),
      steps: [step("g", "log", { message: "hello" })],
    });
    const result = await strut.run(wf, {});
    const res = await strut.app.request(`/workflows/mem-stream/runs/${result.runId}/stream`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("run.start"));
    assert.ok(text.includes("event: done"));
  });

  it("rebuildRegistry is a no-op when the registry was injected", async () => {
    const myStep = defineStep({
      type: "fixed",
      input: z.object({}),
      output: z.any(),
      async run() {
        return 1;
      },
    });
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      registry: await createRegistry([myStep]),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const before = Object.keys(strut.getRegistry()).sort();
    await strut.rebuildRegistry();
    const after = Object.keys(strut.getRegistry()).sort();
    assert.deepEqual(before, after);
  });

  it("serves run history from an in-memory store (list, lookup, events)", async () => {
    const memStore = new MemoryRunStore();
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: memStore,
      serveUi: false,
      enableChat: false,
    });

    const wf = flow("mem-test", {
      input: z.object({}),
      steps: [step("g", "log", { message: "hello" })],
    });

    const result = await strut.run(wf, {});
    assert.equal(result.status, "success");

    // Every read endpoint works over the memory store — it is a complete
    // ephemeral backend, not a write-only stub.
    const list = await strut.app.request("/workflows/mem-test/runs");
    assert.equal(list.status, 200);
    const runs = (await list.json()) as { runId: string; status: string }[];
    assert.deepEqual(runs.map((r) => [r.runId, r.status]), [[result.runId, "success"]]);

    const one = await strut.app.request(`/workflows/mem-test/runs/${result.runId}`);
    assert.equal(one.status, 200);
    assert.equal(((await one.json()) as { status: string }).status, "success");

    const events = await strut.app.request(`/workflows/mem-test/runs/${result.runId}/events`);
    assert.equal(events.status, 200);
    const types = ((await events.json()) as { type: string }[]).map((e) => e.type);
    assert.ok(types.includes("run.start") && types.includes("run.end"));

    const missing = await strut.app.request("/workflows/mem-test/runs/nope");
    assert.equal(missing.status, 404);
  });

  it("serves a workflow's runs a page at a time, newest first", async () => {
    const memStore = new MemoryRunStore();
    const strut = await createStrut({ workspace: new WorkspaceManager(tempDir), store: memStore, serveUi: false, enableChat: false });
    // 120 finished runs, and one with a log but no summary (cut off).
    const ids = Array.from({ length: 120 }, (_, i) => String(1761000000000 + i));
    for (const runId of ids) {
      await memStore.finalize("paged", runId, { runId, workflow: "paged", status: "success", startedAt: new Date(Number(runId)).toISOString() } as never);
    }
    const stale = "1761000000500";
    await memStore.append("paged", stale, { ts: new Date().toISOString(), runId: stale, path: "paged", type: "run.start" } as never);
    const newestFirst = [stale, ...ids.reverse()];
    const page = async (q: string) => ((await (await strut.app.request(`/workflows/paged/runs${q}`)).json()) as Array<{ runId: string; status: string }>);

    const first = await page("");
    assert.deepEqual(first.map((r) => r.runId), newestFirst.slice(0, 50), "50 by default");
    assert.equal(first[0].status, "stale", "a run with no summary is a row of its own");
    const next = await page(`?limit=30&before=${first[first.length - 1].runId}`);
    assert.deepEqual(next.map((r) => r.runId), newestFirst.slice(50, 80));
    assert.deepEqual((await page(`?limit=500&before=${next[next.length - 1].runId}`)).map((r) => r.runId), newestFirst.slice(80));
    assert.deepEqual(await page(`?before=${newestFirst[newestFirst.length - 1]}`), [], "nothing older than the oldest");
  });

  it("custom steps can `import \"strut\"` from a workspace outside the package tree", async () => {
    // tempDir is under the OS tmpdir — no `strut` package is reachable by
    // walking up from it. The resolve hook (strut-resolver.ts) maps the bare
    // specifier to this running strut, so the step gets the same defineStep/z.
    const ws = new WorkspaceManager(tempDir);
    await ws.publishStep(
      "hook-step",
      `import { z, defineStep } from "strut";
       export default defineStep({
         type: "hook-step",
         input: z.object({ name: z.string() }),
         output: z.string(),
         async run({ input }) { return "hi " + input.name; },
       });`,
    );
    const strut = await createStrut({ workspace: ws, store: new MemoryRunStore(), serveUi: false, enableChat: false, stt: false });
    assert.ok("hook-step" in strut.getRegistry(), "step importing strut loads from an out-of-tree workspace");
    const { z: ourZ } = await import("zod");
    const def = strut.getRegistry()["hook-step"]!;
    assert.ok(def.input instanceof ourZ.ZodObject, "the step's zod is this process's zod (one module instance)");
  });

  it("custom steps published before the rename can still `import \"vein\"`", async () => {
    // Pre-#1664 step versions live in the graph verbatim (their content hash
    // is their identity), so the resolve hook keeps the old bare specifier.
    const ws = new WorkspaceManager(tempDir);
    await ws.publishStep(
      "legacy-hook-step",
      `import { z, defineStep } from "vein";
       export default defineStep({
         type: "legacy-hook-step",
         input: z.object({}),
         output: z.string(),
         async run() { return "still here"; },
       });`,
    );
    const strut = await createStrut({ workspace: ws, store: new MemoryRunStore(), serveUi: false, enableChat: false, stt: false });
    assert.ok("legacy-hook-step" in strut.getRegistry(), "step importing the old package name loads");
  });

  it("a non-file WorkspaceStore gets in-memory store defaults and still loads custom steps", async () => {
    const ws = pathlessWorkspace(new WorkspaceManager(tempDir));
    // Import-free step source (the temp dir sits outside the project tree,
    // so `import "strut"` wouldn't resolve — same trick as registry.test.ts).
    await ws.publishStep(
      "conf-step",
      `export default {
        type: "conf-step",
        input: { _def: { typeName: 'ZodObject', shape: () => ({}) } },
        output: { _def: { typeName: 'ZodAny' } },
        async run() { return "ok"; },
      };`,
    );
    const strut = await createStrut({ workspace: ws, dataDir: join(tempDir, "data"), serveUi: false, enableChat: false });
    assert.ok(strut.store instanceof MemoryRunStore, "run store defaults to memory for a non-file workspace");
    assert.equal(strut.dataDir, join(tempDir, "data"));
    assert.ok("conf-step" in strut.getRegistry(), "custom steps load via materializeCustomSteps()");
    const health = (await (await strut.app.request("/health")).json()) as { dataDir: string };
    assert.equal(health.dataDir, join(tempDir, "data"));
    const meta = await strut.app.request("/workflows/nope");
    assert.equal(meta.status, 404);
  });

  it("actor secrets default to a file beside a FILE deployment secret store, whatever the workspace kind", async () => {
    // The mcp lab host: a GRAPH workspace (stood in for by a pathless one)
    // with file stores under dataDir — and no `actorSecretStore` passed. A
    // credential hive pushes must outlive the process, so the default follows
    // the deployment secret store's kind, not the workspace's.
    const dataDir = join(tempDir, "data");
    const boot = () =>
      createStrut({
        workspace: pathlessWorkspace(new WorkspaceManager(tempDir)),
        dataDir,
        store: new MemoryRunStore(),
        secretStore: new FileSecretStore(dataDir),
        serveUi: false,
        enableChat: false,
        stt: false,
      });
    const put = (strut: Awaited<ReturnType<typeof boot>>) =>
      strut.app.request("/actors/hive-user-1/secrets/GITHUB_TOKEN", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: "ghp_survives" }),
      });

    const first = await boot();
    assert.equal((await put(first)).status, 200);
    const { readFile } = await import("node:fs/promises");
    const raw = await readFile(join(dataDir, "actor-secrets.json"), "utf8");
    assert.ok(!raw.includes("ghp_survives"), "encrypted at rest, beside secrets.json");

    // A second instance over the same dataDir — a restart — still has it.
    const second = await boot();
    const listed = (await (await second.app.request("/actors/hive-user-1/secrets")).json()) as {
      secrets: { name: string }[];
    };
    assert.deepEqual(listed.secrets.map((x) => x.name), ["GITHUB_TOKEN"]);
    const svc = second.services as unknown as StrutCapabilities;
    assert.equal(await svc.secrets.forPrincipal!("hive-user-1").get("GITHUB_TOKEN"), "ghp_survives");
    assert.equal(await svc.secrets.get("GITHUB_TOKEN"), undefined, "never the deployment's");

    // And with an in-memory deployment store, actor secrets stay in memory:
    // nothing is written under dataDir for them.
    const memDir = join(tempDir, "mem");
    const mem = await createStrut({
      workspace: pathlessWorkspace(new WorkspaceManager(tempDir)),
      dataDir: memDir,
      store: new MemoryRunStore(),
      secretStore: new MemorySecretStore(),
      serveUi: false,
      enableChat: false,
      stt: false,
    });
    assert.equal((await put(mem)).status, 200);
    await assert.rejects(readFile(join(memDir, "actor-secrets.json"), "utf8"), "memory store writes no file");
  });

  it("dataDir defaults to the file workspace root and is overridable", async () => {
    const a = await createStrut({ workspace: new WorkspaceManager(tempDir), serveUi: false, enableChat: false });
    assert.equal(a.dataDir, tempDir);
    const b = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      dataDir: join(tempDir, "elsewhere"),
      serveUi: false,
      enableChat: false,
    });
    assert.equal(b.dataDir, join(tempDir, "elsewhere"));
  });

  it("GET /workflows decorates entries with lastRunAt from the run store", async () => {
    const ws = new WorkspaceManager(tempDir);
    await ws.publishWorkflow("ran", "v1", { steps: [{ id: "g", type: "log", config: { message: "x" } }] });
    await ws.publishWorkflow("never", "v1", { steps: [{ id: "g", type: "log", config: { message: "x" } }] });
    const strut = await createStrut({
      workspace: ws,
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
    });
    const result = await strut.run("ran", {});
    const res = await strut.app.request("/workflows");
    const list = (await res.json()) as { name: string; lastRunAt?: number }[];
    const byName = Object.fromEntries(list.map((w) => [w.name, w.lastRunAt]));
    assert.equal(byName["ran"], Number(result.runId));
    assert.equal(byName["never"], undefined);
  });

  it("GET /workflows?q= filters by name, category and description", async () => {
    const ws = new WorkspaceManager(tempDir);
    const steps = [{ id: "g", type: "log", config: { message: "x" } }];
    await ws.publishWorkflow("daily-digest", "v1", { steps }, "Summarize the day");
    await ws.publishWorkflow("slack-backfill", "v1", { steps });
    await ws.publishWorkflow("clip", "v1", { steps });
    const strut = await createStrut({ workspace: ws, store: new MemoryRunStore(), serveUi: false, enableChat: false, job: false, orchestrator: false, builder: false, systemWorkflows: false, browserWorkflows: false, journeyWorkflows: false, privacyWorkflows: false, mediaWorkflows: false });
    const names = async (q: string) =>
      ((await (await strut.app.request(`/workflows?q=${encodeURIComponent(q)}`)).json()) as { name: string }[]).map((w) => w.name);
    assert.deepEqual(await names("slack"), ["slack-backfill"]);
    assert.deepEqual(await names("summarize"), ["daily-digest"]);
    assert.deepEqual(await names("slack summarize"), []);
    assert.equal((await names("")).length, 3);
  });

  it("resolves + applies a declared promotion (run output → target param)", async () => {
    const ws = new WorkspaceManager(tempDir);
    // Target workflow whose `system` param we'll promote into.
    await ws.publishWorkflow("target", "v1", {
      steps: [{ id: "g", type: "log", config: { message: "{{ params.system }}" } }],
      params: { system: "old" },
    });
    // Optimizer workflow: emits `{ bestPrompt }` and declares a promote to target.
    await ws.publishWorkflow("opt", "v1", {
      steps: [{ id: "best", type: "emit", config: {} }],
      promotes: [{ from: "bestPrompt", to: "target.system", label: "Sys" }],
    });

    const emit = defineStep({
      type: "emit",
      input: z.object({}),
      output: z.any(),
      async run() {
        return { bestPrompt: "new winner" };
      },
    });

    const strut = await createStrut({
      workspace: ws,
      registry: await createRegistry([emit]),
      store: new FileRunStore(tempDir),
      serveUi: false,
      enableChat: false,
    });

    const result = await strut.run("opt", {});
    assert.equal(result.status, "success");

    // GET promotions resolves the run-output value + the target's current value.
    const pRes = await strut.app.request(`/workflows/opt/runs/${result.runId}/promotions`);
    assert.equal(pRes.status, 200);
    const proms = (await pRes.json()) as any[];
    assert.equal(proms.length, 1);
    assert.equal(proms[0].value, "new winner");
    assert.equal(proms[0].current, "old");
    assert.equal(proms[0].target.workflow, "target");
    assert.equal(proms[0].target.param, "system");
    assert.equal(proms[0].resolved, true);

    // POST promote writes it + publishes a new target version.
    const applyRes = await strut.app.request(`/workflows/opt/runs/${result.runId}/promote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: "target.system" }),
    });
    assert.equal(applyRes.status, 200);
    const applied = (await applyRes.json()) as any;
    assert.equal(applied.version, "v2");
    assert.equal(applied.before, "old");
    assert.equal(applied.after, "new winner");

    const flow = await ws.getWorkflow("target");
    assert.equal(flow.params?.["system"], "new winner");
  });

  it("returns [] promotions when the workflow declares none", async () => {
    const ws = new WorkspaceManager(tempDir);
    await ws.publishWorkflow("plain", "v1", {
      steps: [{ id: "g", type: "log", config: { message: "hi" } }],
    });
    const strut = await createStrut({
      workspace: ws,
      store: new FileRunStore(tempDir),
      serveUi: false,
      enableChat: false,
    });
    const result = await strut.run("plain", {});
    const pRes = await strut.app.request(`/workflows/plain/runs/${result.runId}/promotions`);
    assert.equal(pRes.status, 200);
    assert.deepEqual(await pRes.json(), []);
  });
});

describe("listen()", () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = join(tmpdir(), `strut-listen-${randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
  });
  afterEach(async () => {
    await closeStruts();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("binds an OS-picked port on 0, honors the host, and prints a ready line", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
      stt: false,
    });
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    let port: number;
    try {
      port = await strut.listen(0, "127.0.0.1");
    } finally {
      console.log = orig;
    }
    try {
      assert.ok(port > 0, `expected a real port, got ${port}`);
      const ready = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((j) => j?.event === "ready");
      assert.deepEqual(ready, { event: "ready", port, host: "127.0.0.1" });
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { ok: boolean }).ok, true);
    } finally {
      await strut.close();
    }
    await assert.rejects(fetch(`http://127.0.0.1:${port}/health`), "server should be closed");
  });

  it("puts the API key on the ready line only when STRUT_READY_KEY is set", async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
      stt: false,
    });
    const lines: string[] = [];
    const orig = console.log;
    const prevKey = process.env["STRUT_API_KEY"];
    const prevReady = process.env["STRUT_READY_KEY"];
    process.env["STRUT_API_KEY"] = "launch-key";
    process.env["STRUT_READY_KEY"] = "1";
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    let port: number;
    try {
      port = await strut.listen(0, "127.0.0.1");
    } finally {
      console.log = orig;
      if (prevKey === undefined) delete process.env["STRUT_API_KEY"]; else process.env["STRUT_API_KEY"] = prevKey;
      if (prevReady === undefined) delete process.env["STRUT_READY_KEY"]; else process.env["STRUT_READY_KEY"] = prevReady;
    }
    try {
      const ready = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((j) => j?.event === "ready");
      assert.deepEqual(ready, { event: "ready", port, host: "127.0.0.1", key: "launch-key" });
    } finally {
      await strut.close();
    }
  });

  it("rejects when the port is taken instead of crashing the process", async () => {
    const mk = () =>
      createStrut({
        workspace: new WorkspaceManager(tempDir),
        store: new MemoryRunStore(),
        serveUi: false,
        enableChat: false,
        stt: false,
      });
    const a = await mk();
    const port = await a.listen(0, "127.0.0.1");
    const b = await mk();
    try {
      await assert.rejects(b.listen(port, "127.0.0.1"), /EADDRINUSE/);
    } finally {
      await a.close();
      await b.close();
    }
  });
});

// ── The gate: with a key configured, nothing is served without it ─────────

/** The visitor's sign-in routes (plans/app-repos.md §5.2): open to anyone.
 *  And a signed-in visitor's withdrawal (plans/browser-workers.md), which
 *  checks the visitor's session and their key's signature itself. */
const VISITOR_SIGN_IN_ROUTES = ["GET /visitors", "GET /visitors/challenge", "GET /visitors/lnurl", "POST /visitors/session", "DELETE /visitors/session", "POST /visitors/withdraw", "GET /visitors/upgrade-to-peel", "POST /visitors/upgrade-to-peel", "DELETE /visitors/upgrade-to-peel"];
/** And Peel's link (plans/people-and-hosts.md §2.1): the challenge and the
 *  key's signature are the credential (src/people-link.test.ts). And a
 *  device's pairing (src/devices.ts): the code an admin types and the poll
 *  handle strut signed (src/devices.test.ts). */
const SIGN_IN_ROUTES = [...VISITOR_SIGN_IN_ROUTES, "POST /people/link", "GET /people/challenge", "POST /people/token", "POST /devices/pair", "POST /devices/pair/token"];

describe("the API key gate", () => {
  const KEY = "gate-key";
  const PEER = "peer-key";
  const auth = { headers: { authorization: `Bearer ${KEY}` } };
  let tempDir: string;
  let savedKey: string | undefined;
  let savedPeerKey: string | undefined;
  beforeEach(async () => {
    savedKey = process.env["STRUT_API_KEY"];
    savedPeerKey = process.env["STRUT_PEER_KEY"];
    delete process.env["STRUT_API_KEY"];
    delete process.env["STRUT_PEER_KEY"];
    tempDir = join(tmpdir(), `strut-gate-${randomUUID()}`);
    await mkdir(join(tempDir, "dist", "assets"), { recursive: true });
    await writeFile(join(tempDir, "dist", "index.html"), "<html>the strut ui</html>");
    await writeFile(join(tempDir, "dist", "assets", "app.js"), "// the bundle");
  });
  afterEach(async () => {
    await closeStruts();
    if (savedKey === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = savedKey;
    if (savedPeerKey === undefined) delete process.env["STRUT_PEER_KEY"];
    else process.env["STRUT_PEER_KEY"] = savedPeerKey;
    await rm(tempDir, { recursive: true, force: true });
  });

  /** A whole strut — UI, chat, audio routes — plus a route a host mounted. */
  const boot = async () => {
    const strut = await createStrut({
      workspace: new WorkspaceManager(join(tempDir, "ws")),
      store: new MemoryRunStore(),
      webDist: join(tempDir, "dist"),
      scheduler: false,
    });
    strut.app.get("/host/mounted", (c) => c.json({ ok: true }));
    strut.app.post("/host/mounted", (c) => c.json({ ok: true }));
    return strut;
  };

  it("every registered route answers 401 without the key — reads included", async () => {
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    // Every route the app holds, middleware and the UI's catch-all aside,
    // with its params filled in — so a route added later is covered too.
    const routes = [...new Set(
      strut.app.routes
        .filter((r) => r.method !== "ALL" && r.path !== "*")
        .map((r) => `${r.method} ${r.path.replace(/:[A-Za-z]+(\{[^}]*\})?/g, "x")}`),
    )].filter((r) => r !== "GET /health" && r !== "POST /auth/session" && r !== "DELETE /auth/session" && !SIGN_IN_ROUTES.includes(r));
    // `GET /public/*` is open by design (src/public-routes.ts): it serves only
    // what a person made public, and with nothing public it serves nothing.
    // So is `GET /llms.txt` (plans/paid-runs.md §10): the public view as a page.
    const publicReads = routes.filter((r) => /^GET \/public(?:\/|$)/.test(r) || r === "GET /llms.txt");
    // A visitor's page calls its app here (plans/public-surface.md §5): open,
    // and with nothing in the public view it opens no app. And anyone's
    // launch and the launcher's cancel (plans/paid-runs.md §3): open, by
    // name, and with nothing runnable they launch nothing. And buying credit
    // and claiming it (§3's table, §4.4): open, and on a server that never
    // priced anything they sell and find nothing.
    const visitorDoor = "POST /public/mcp";
    // And anyone's call of a runnable step (§6, work item 6): open, by name,
    // and with nothing runnable it calls nothing.
    const publicPosts = [visitorDoor, "POST /public/workflows/x/run", "POST /public/workflows/x/runs/x/cancel", "POST /public/steps/x/run", "POST /public/credit", "POST /public/credit/claim"];
    const gated = routes.filter((r) => !publicReads.includes(r) && !publicPosts.includes(r));
    for (const r of publicPosts) assert.ok(routes.includes(r), r);
    assert.deepEqual(routes.filter((r) => r.startsWith("POST /public")).sort(), [...publicPosts].sort(), "no other POST under /public is open");
    assert.ok(gated.length > 80, `swept ${gated.length} routes`);
    assert.ok(gated.includes("GET /workflows/x/runs/x/transcripts/x"));
    assert.ok(gated.includes("GET /host/mounted"));
    assert.ok(gated.includes("PUT /public-view") && gated.includes("GET /public-view"), "the record itself is behind the key");
    assert.ok(gated.includes("GET /public-view/runnable"), "what a runnable item costs here is behind the key");
    assert.ok(gated.includes("GET /earnings/wallet") && gated.includes("PUT /earnings/wallet"), "the wallet is behind the key");
    for (const r of ["GET /earnings", "GET /earnings/entries", "POST /earnings/withdraw"]) assert.ok(gated.includes(r), `${r} is behind the key`);
    for (const r of ["GET /tasks/payouts", "PUT /tasks/payouts/settings"]) assert.ok(gated.includes(r), `${r} is behind the key`);
    assert.deepEqual(gated.filter((r) => /^[A-Z]+ \/tasks/.test(r) && !r.includes("/tasks/payouts")), [], "nothing else answers under /tasks: strut keeps no task store");
    for (const route of gated) {
      const [method, path] = route.split(" ") as [string, string];
      assert.equal((await strut.app.request(path, { method })).status, 401, route);
      assert.equal((await strut.app.request(path, { method, headers: { authorization: "Bearer nope" } })).status, 401, route);
    }
    assert.ok(publicReads.length >= 15, publicReads.join(", "));
    assert.ok(publicReads.includes("GET /llms.txt"), "llms.txt is open");
    for (const route of publicReads) {
      const path = route.slice(4);
      const res = await strut.app.request(path);
      if (path === "/public/mcp") {
        assert.equal(res.status, 405, "the visitor door takes POST");
        continue;
      }
      assert.ok(res.status === 200 || res.status === 404, `${route} → ${res.status}`);
      // A worker invite's page (plans/human-steps.md §5.8) is static: the
      // invite rides after `#`, so it holds nothing but its own script.
      if (path === "/public/join" || path === "/public/join/qrcode.js" || path === "/public/join/peel.png" || path === "/public/brand") {
        assert.equal(res.status, 200, route);
        continue;
      }
      if (!["/public", "/public/workflows", "/public/steps", "/public/concepts", "/public/apps"].includes(path)) assert.equal(res.status, 404, `${route} serves nothing on an empty surface`);
    }
    for (const route of publicPosts.filter((r) => r !== visitorDoor)) {
      const res = await strut.app.request(route.slice(5), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(res.status, 404, `${route} launches or sells nothing on an empty surface`);
    }
    // The visitor's sign-in (plans/app-repos.md §5.2): open, and where the
    // public view names no method it signs nobody in.
    assert.deepEqual(await (await strut.app.request("/visitors")).json(), { methods: [], visitorKey: "root" });
    assert.equal((await strut.app.request("/visitors/challenge")).status, 404);
    assert.equal((await strut.app.request("/visitors/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method: "key", challenge: "x" }) })).status, 401);
    // A withdrawal is the route's own to refuse: nobody is signed in.
    const withdraw = await strut.app.request("/visitors/withdraw", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ invoice: "lnbc1" }) });
    assert.equal(withdraw.status, 401);
    assert.match(((await withdraw.json()) as { error: string }).error, /sign in first/);
    // A POST under /public by any other name is behind the key.
    assert.equal((await strut.app.request("/public/workflows/x/runs/x/pause", { method: "POST" })).status, 401);
    // A path no route answers is not the UI either.
    assert.equal((await strut.app.request("/nope")).status, 401);
    assert.equal((await strut.app.request("/", { method: "POST" })).status, 401);
  });

  it("the peer key reads every route, launches, and reaches a run's control — every other route is 403", async () => {
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_PEER_KEY"] = PEER;
    const routes = [...new Set(
      strut.app.routes
        .filter((r) => r.method !== "ALL" && r.path !== "*")
        .map((r) => `${r.method} ${r.path.replace(/:[A-Za-z]+(\{[^}]*\})?/g, "x")}`),
    )].filter((r) => r !== "POST /auth/session" && r !== "DELETE /auth/session" && !SIGN_IN_ROUTES.includes(r)); // the login, open to anyone
    // A launch, a run's control, and the publisher's ping to sync subscriptions.
    const peerPost = /^POST (?:\/workflows\/x\/(?:x\/run|run|runs\/x\/(?:cancel|pause|resume))|\/packages\/subscriptions\/sync)$/;
    // `POST /public/mcp` is a visitor's door, open to anyone (plans/public-surface.md §5).
    // The wallet is full scope only, its read included (plans/paid-runs.md §9).
    // Earnings too (§8): the books are an admin's, like the wallet. And the
    // credit this strut bought at other struts (§10), and a served box's
    // state (plans/app-repos.md §4.4). And workers' payouts
    // (src/payments/payout-routes.ts): money, like the earnings.
    // And the Concept branches (plans/concept-evals.md items b, d): a branch
    // does not cross to another strut, nor does its compare with main.
    // And people's names (plans/people-and-hosts.md §1): an admin's read.
    // And an app's database, every row of it (plans/apps.md §4.4).
    // And a host's places (plans/jamie-in-tribes.md §5.4): its key's alone; and a
    // person's, which need the token Peel holds for a box. And whether the
    // voice service joins group calls (src/voice.ts): a call is a person's.
    // And a person's linked accounts
    // (plans/people-and-hosts.md §2.1): a host's call with the key, for its
    // signed-in person, or an admin's own. And a person's inbox (`src/inbox.ts`):
    // scoped to the actor (`full` with actor or `peer:person`, never a plain peer key).
    // And a workflow's keys (src/workflow-keys.ts): an admin's.
    const fullOnlyReads = ["GET /workflows/x/keys", "GET /people/accounts", "GET /people/accounts/lookup", "GET /voice/calls", "GET /people", "GET /apps/x/data", "GET /hosts/places", "GET /people/places", "GET /earnings/wallet", "GET /earnings", "GET /earnings/entries", "GET /remote/credit", "GET /serve", "GET /tasks/payouts", "GET /branches", "GET /branches/x/compare", "GET /tests", "GET /inbox", "GET /inbox/changes"];
    for (const r of fullOnlyReads) assert.ok(routes.includes(r), r);
    // So are anyone's launch, its cancel and a tool's call (plans/paid-runs.md §3).
    const publicPost = /^POST \/public\/(?:mcp|credit|credit\/claim|workflows\/x\/(?:run|runs\/x\/cancel)|steps\/x\/run)$/;
    const allowed = routes.filter((r) => (r.startsWith("GET ") && !fullOnlyReads.includes(r)) || peerPost.test(r) || publicPost.test(r));
    assert.equal(allowed.filter((r) => r.startsWith("POST ")).length, 12, allowed.join(", "));
    assert.ok(allowed.includes("GET /host/mounted"));
    assert.ok(routes.includes("POST /host/mounted") && !allowed.includes("POST /host/mounted"));
    for (const route of routes) {
      const [method, path] = route.split(" ") as [string, string];
      const write = method !== "GET" && method !== "HEAD";
      const res = await strut.app.request(path, {
        method,
        headers: { authorization: `Bearer ${PEER}`, "content-type": "application/json" },
        ...(write ? { body: "{}" } : {}),
      });
      await res.body?.cancel(); // a stream route answers at once and tails
      if (allowed.includes(route)) assert.ok(res.status !== 401 && res.status !== 403, `${route} → ${res.status}`);
      else assert.equal(res.status, 403, route);
    }
    // A host's route is covered like strut's own: the deployment key writes it.
    assert.equal((await strut.app.request("/host/mounted", { method: "POST", ...auth })).status, 200);
    // A person token (minted by the deployment) is a peer at this gate too.
    const minted = await strut.app.request("/peers/tokens", { method: "POST", headers: { ...auth.headers, "content-type": "application/json" }, body: JSON.stringify({ actor: "tom-1" }) });
    const person = { authorization: `Bearer ${((await minted.json()) as { token: string }).token}`, "content-type": "application/json" };
    assert.equal((await strut.app.request("/workflows", { headers: person })).status, 200);
    assert.equal((await strut.app.request("/host/mounted", { method: "POST", headers: person })).status, 403);
    assert.equal((await strut.app.request("/secrets/X", { method: "PUT", headers: person, body: JSON.stringify({ value: "v" }) })).status, 403);
    // `?key=` carries it like the deployment key; unset, it opens nothing.
    assert.equal((await strut.app.request(`/workflows?key=${PEER}`)).status, 200);
    delete process.env["STRUT_PEER_KEY"];
    assert.equal((await strut.app.request("/workflows", { headers: { authorization: `Bearer ${PEER}` } })).status, 401);
  });

  it("a request strut makes to itself (app/look's page) passes the gate as the actor it names — not the header's, not the host hook's", async () => {
    process.env["STRUT_API_KEY"] = KEY;
    const store = new MemoryRunStore();
    const workspace = new WorkspaceManager(join(tempDir, "ws"));
    const strut = await createStrut({
      workspace,
      store,
      serveUi: false,
      scheduler: false,
      // mcp's shape: the host names the actor from its own credential.
      resolveActor: () => "host-said",
      resolveScope: () => "peer",
    });
    await workspace.publishWorkflowByContent("hello", "name: hello\nsteps:\n  - id: say\n    type: log\n    config:\n      message: hi\n");
    const launch = (marked: boolean) => {
      const req = new Request("http://strut.invalid/workflows/hello/run", {
        method: "POST",
        headers: { "content-type": "application/json", "x-strut-actor": "mallory-9" },
        body: "{}",
      });
      return strut.app.fetch(marked ? inProcessRequest(req, "evan-1") : req);
    };
    assert.equal((await launch(false)).status, 401, "the same request from outside");
    const res = await launch(true);
    assert.equal(res.status, 202, await res.clone().text());
    const { runId } = (await res.json()) as { runId: string };
    for (let i = 0; i < 100 && !store.getSummary("hello", runId); i++) await new Promise((r) => setTimeout(r, 10));
    const summary = store.getSummary("hello", runId);
    assert.equal(summary?.actor, "evan-1");
    assert.notEqual(summary?.origin, "peer", "full scope, whatever the host's hook says");
    // A request with no actor is still strut's own, and names nobody.
    const anon = await strut.app.fetch(inProcessRequest(new Request("http://strut.invalid/secrets"), undefined));
    assert.equal(anon.status, 200);
    // The mark is the object: a copy of a marked request is a stranger.
    const copy = new Request(inProcessRequest(new Request("http://strut.invalid/secrets"), "evan-1"));
    assert.equal((await strut.app.fetch(copy)).status, 401);
  });

  it("a host's resolveScope decides who is a peer — behind its own gate, with no key here", async () => {
    // mcp's shape: labAuth authenticates and maps its JWT's scope; strut
    // runs open (no STRUT_API_KEY) and enforces what the scope may do.
    const strut = await createStrut({
      workspace: new WorkspaceManager(join(tempDir, "ws")),
      store: new MemoryRunStore(),
      serveUi: false,
      scheduler: false,
      resolveScope: (c) => (c.req.header("x-test-scope") === "peer" ? "peer" : undefined),
    });
    const peer = { "x-test-scope": "peer", "content-type": "application/json" };
    const put = (headers: Record<string, string>) =>
      strut.app.request("/secrets/X", { method: "PUT", headers, body: JSON.stringify({ value: "v" }) });
    assert.equal((await strut.app.request("/workflows", { headers: peer })).status, 200);
    assert.equal((await put(peer)).status, 403);
    assert.equal((await strut.app.request("/workflows/nope/run", { method: "POST", headers: peer, body: "{}" })).status, 404);
    assert.equal((await put({ "content-type": "application/json" })).status, 200, "undefined is full");
  });

  it("a session: the key buys a cookie at POST /auth/session, which then opens the gate as the key does, until it expires or DELETE ends it", async () => {
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_PEER_KEY"] = PEER;
    const json = { "content-type": "application/json" };
    const login = (body: unknown, headers: Record<string, string> = {}) =>
      strut.app.request("/auth/session", { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });

    // The login takes no credential and refuses a wrong key (slowly), a bad body, a long actor.
    const t0 = Date.now();
    assert.equal((await login({ key: "nope" })).status, 401);
    assert.ok(Date.now() - t0 >= 400, "a wrong key waits");
    assert.equal((await strut.app.request("/auth/session", { method: "POST" })).status, 401, "no body");
    assert.equal((await login({ key: KEY, actor: "x".repeat(121) })).status, 400);
    assert.equal((await login({ key: KEY, actor: 7 })).status, 400);

    // The right key: a session naming its actor, as an HttpOnly cookie.
    const res = await login({ key: KEY, actor: " evan-1 " });
    assert.equal(res.status, 200);
    const session = (await res.json()) as { actor?: string; exp: number };
    assert.equal(session.actor, "evan-1");
    assert.ok(session.exp > Date.now() + 11 * 3_600_000);
    const setCookie = res.headers.get("set-cookie")!;
    assert.match(setCookie, /^strut_session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
    assert.ok(!/Secure/.test(setCookie), "plain http: no Secure");
    assert.match((await login({ key: KEY }, { "x-forwarded-proto": "https" })).headers.get("set-cookie")!, /; Secure$/);
    const cookie = setCookie.split(";")[0]!;
    const ui = { cookie, "x-strut-ui": "1" };

    // It opens the gate: a read bare, a write with the UI header, a file
    // read only with the header; /health tells it everything.
    assert.equal((await strut.app.request("/workflows", { headers: { cookie } })).status, 200);
    assert.equal((await strut.app.request("/host/mounted", { headers: { cookie } })).status, 200);
    assert.ok("dataDir" in ((await (await strut.app.request("/health", { headers: { cookie } })).json()) as object));
    assert.deepEqual(await (await strut.app.request("/auth/session", { headers: { cookie } })).json(), session);
    assert.equal((await strut.app.request("/auth/session", { headers: auth.headers })).status, 404, "the key has no session");
    const put = (headers: Record<string, string>) =>
      strut.app.request("/secrets/X", { method: "PUT", headers: { ...json, ...headers }, body: JSON.stringify({ value: "v" }) });
    assert.equal((await put({ cookie })).status, 401, "a write without the UI header");
    assert.equal((await put(ui)).status, 200);
    assert.equal((await strut.app.request("/host/mounted", { method: "POST", headers: ui })).status, 200);
    assert.equal((await strut.app.request("/artifacts/r1", { headers: { cookie } })).status, 401, "a file read on the cookie alone");
    assert.equal((await strut.app.request("/artifacts/r1/page.html", { headers: { cookie } })).status, 401);
    assert.equal((await strut.app.request("/artifacts/r1", { headers: ui })).status, 200, "the listing fetch, which mints the token");
    assert.equal((await strut.app.request("/peers/org/jobs/j1/files/plan.md", { headers: { cookie } })).status, 401, "a peer's file, read through, is a file read");
    assert.equal((await strut.app.request("/peers/org/jobs/j1/files/plan.md", { headers: ui })).status, 404, "past the gate with the header: no such peer");
    assert.equal((await strut.app.request("/peers", { headers: { cookie } })).status, 200, "the peer list is no file");
    assert.equal((await strut.app.request("/secrets/X", { method: "PUT", headers: { ...json, cookie: "strut_session=forged.forged", "x-strut-ui": "1" }, body: "{}" })).status, 401);

    // A session is the key's equal and no more: the peer key beside it does
    // not narrow it, and nothing it does is `peer`.
    assert.equal((await strut.app.request("/host/mounted", { method: "POST", headers: { ...ui, authorization: `Bearer ${PEER}` } })).status, 200);

    // Sign out: the cookie is cleared; needs no credential (the peer key, nothing).
    const out = await strut.app.request("/auth/session", { method: "DELETE", headers: { cookie } });
    assert.equal(out.status, 204);
    assert.equal(out.headers.get("set-cookie"), "strut_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
    assert.equal((await strut.app.request("/auth/session", { method: "DELETE" })).status, 204);
    assert.equal((await strut.app.request("/auth/session", { method: "DELETE", headers: { authorization: `Bearer ${PEER}` } })).status, 204);

    // Expiry: a short-lived session runs out; a rotated key ends every one.
    process.env["STRUT_SESSION_HOURS"] = String(20 / 3_600_000); // 20 ms
    const brief = (await login({ key: KEY })).headers.get("set-cookie")!.split(";")[0]!;
    delete process.env["STRUT_SESSION_HOURS"];
    assert.equal((await strut.app.request("/workflows", { headers: { cookie: brief } })).status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await strut.app.request("/workflows", { headers: { cookie: brief } })).status, 401, "expired");
    assert.equal((await strut.app.request("/workflows", { headers: { cookie } })).status, 200, "the long one still holds");
    process.env["STRUT_API_KEY"] = "rotated";
    assert.equal((await strut.app.request("/workflows", { headers: { cookie } })).status, 401, "rotated: signed under the old key");

    // No key configured: nothing to sign in to, and nothing to open — everything is.
    delete process.env["STRUT_API_KEY"];
    assert.equal((await login({ key: KEY })).status, 400);
    assert.equal((await strut.app.request("/workflows", { headers: { cookie } })).status, 200);
  });

  it("a sign-in ticket: the key mints one for an actor, the page trades it once at POST /auth/session for that actor's session", async () => {
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_PEER_KEY"] = PEER;
    const json = { "content-type": "application/json" };
    const mint = (body: unknown, headers: Record<string, string> = auth.headers) =>
      strut.app.request("/auth/ticket", { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
    const trade = (body: unknown) =>
      strut.app.request("/auth/session", { method: "POST", headers: { ...json, "x-strut-ui": "1" }, body: JSON.stringify(body) });
    const minted = async (actor: string) => ((await (await mint({ actor })).json()) as { ticket: string }).ticket;

    // Minting is full scope: no credential is 401, a peer or a person 403, a bad actor 400.
    assert.equal((await mint({ actor: "evan-1" }, {})).status, 401);
    assert.equal((await mint({ actor: "evan-1" }, { authorization: `Bearer ${PEER}` })).status, 403);
    const person = (await (await strut.app.request("/peers/tokens", { method: "POST", headers: { ...json, ...auth.headers }, body: JSON.stringify({ actor: "tom-1" }) })).json()) as { token: string };
    assert.equal((await mint({ actor: "tom-1" }, { authorization: `Bearer ${person.token}` })).status, 403);
    for (const actor of [undefined, "", "  ", 7, "x".repeat(121), "evan\n1"]) {
      assert.equal((await mint(actor === undefined ? {} : { actor })).status, 400, JSON.stringify(actor));
    }
    const inProcess = await strut.app.fetch(inProcessRequest(new Request("http://strut.invalid/auth/ticket", { method: "POST", headers: json, body: JSON.stringify({ actor: "evan-1" }) })));
    assert.equal(inProcess.status, 200, "strut's own request is full scope");

    // The ticket: `strut-ticket.<claims>.<hmac>`, `{ actor, role, exp, jti }`, a minute, never cached.
    const res = await mint({ actor: " evanfeenstra-cm3k9x ", role: "admin" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const { ticket, expiresAt } = (await res.json()) as { ticket: string; expiresAt: number };
    assert.match(ticket, /^strut-ticket\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const claims = JSON.parse(Buffer.from(ticket.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(claims).sort(), ["actor", "exp", "jti", "role"]);
    assert.equal(claims["actor"], "evanfeenstra-cm3k9x");
    assert.equal(claims["role"], "admin");
    assert.equal(claims["exp"], expiresAt);
    assert.ok(expiresAt > Date.now() + 55_000 && expiresAt <= Date.now() + 60_000, String(expiresAt - Date.now()));
    assert.ok(typeof claims["jti"] === "string" && (claims["jti"] as string).length >= 16);

    // The trade needs no credential and sets the key login's cookie, naming the ticket's actor.
    const traded = await trade({ ticket });
    assert.equal(traded.status, 200);
    const session = (await traded.json()) as { actor?: string; exp: number; role?: string };
    assert.equal(session.actor, "evanfeenstra-cm3k9x");
    assert.equal(session.role, "admin");
    assert.ok(session.exp > Date.now() + 11 * 3_600_000, "a session's life, not the ticket's");
    const setCookie = traded.headers.get("set-cookie")!;
    assert.match(setCookie, /^strut_session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
    const cookie = setCookie.split(";")[0]!;
    assert.equal((await strut.app.request("/workflows", { headers: { cookie } })).status, 200);
    assert.deepEqual(await (await strut.app.request("/auth/session", { headers: { cookie } })).json(), session);

    // Once: a second trade of the same ticket is refused.
    const again = await trade({ ticket });
    assert.equal(again.status, 401);
    assert.match(((await again.json()) as { error: string }).error, /already used/);
    assert.equal(again.headers.get("set-cookie"), null);

    // The ticket names the actor; a field beside it does not.
    const beside = (await (await trade({ ticket: await minted("evan-1"), actor: "mallory-9" })).json()) as { actor?: string };
    assert.equal(beside.actor, "evan-1");

    // Forged, malformed, another kind of token: 401, and none of them spends a ticket.
    const fresh = await minted("evan-1");
    const [prefix, body, mac] = fresh.split(".") as [string, string, string];
    const otherActor = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), actor: "mallory-9" })).toString("base64url");
    const sessionAsTicket = `strut-ticket.${sessionToken({ actor: "evan-1", exp: Date.now() + 60_000 })}`;
    for (const bad of [`${prefix}.${body}.${mac.slice(0, -2)}xx`, `${prefix}.${otherActor}.${mac}`, `${prefix}.${body}`, "nope", "", sessionAsTicket, person.token, 7, null]) {
      const refused = await trade({ ticket: bad });
      assert.equal(refused.status, 401, String(bad));
      assert.ok(((await refused.json()) as { error?: string }).error);
    }
    assert.equal((await trade({ ticket: fresh })).status, 200, "the real one still trades");

    // Expired: a ticket past its minute is refused; a rotated key refuses every one.
    const brief = signInTicket("evan-1", "admin", 20)!.ticket;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal((await trade({ ticket: brief })).status, 401, "expired");
    const before = await minted("evan-1");
    process.env["STRUT_API_KEY"] = "rotated";
    assert.equal((await trade({ ticket: before })).status, 401, "signed under the old key");

    // The key login is as it was.
    assert.equal((await trade({ key: "rotated", actor: "evan-1" })).status, 200);

    // No key configured: nothing to sign in to, nothing to mint.
    delete process.env["STRUT_API_KEY"];
    assert.equal((await mint({ actor: "evan-1" }, {})).status, 400);
  });

  /** A host's ticket for `actor` (as `role`, or none), traded: the cookie it sets. */
  const signInAs = async (strut: Awaited<ReturnType<typeof boot>>, actor: string, role?: unknown) => {
    const json = { "content-type": "application/json" };
    const minted = await strut.app.request("/auth/ticket", { method: "POST", headers: { ...json, ...auth.headers }, body: JSON.stringify({ actor, ...(role !== undefined ? { role } : {}) }) });
    assert.equal(minted.status, 200, await minted.clone().text());
    const { ticket } = (await minted.json()) as { ticket: string };
    const traded = await strut.app.request("/auth/session", { method: "POST", headers: { ...json, "x-strut-ui": "1" }, body: JSON.stringify({ ticket }) });
    assert.equal(traded.status, 200);
    return { cookie: traded.headers.get("set-cookie")!.split(";")[0]!, session: (await traded.json()) as { actor?: string; exp: number; role?: string } };
  };
  /** Open to anyone, whoever is signed in. */
  const openToAnyone = (r: string) =>
    r === "GET /health" || r === "POST /auth/session" || r === "DELETE /auth/session" || /^POST \/public\/(?:mcp|credit|credit\/claim|workflows\/x\/(?:run|runs\/x\/cancel)|steps\/x\/run)$/.test(r) || /^GET \/public(?:\/|$)/.test(r) || r === "GET /llms.txt" || SIGN_IN_ROUTES.includes(r);
  const everyRoute = (strut: Awaited<ReturnType<typeof boot>>) => [...new Set(
    strut.app.routes
      .filter((r) => r.method !== "ALL" && r.path !== "*")
      .map((r) => `${r.method} ${r.path.replace(/:[A-Za-z]+(\{[^}]*\})?/g, "x")}`),
  )];

  it("a host key (STRUT_HOST_KEYS) passes its ten routes, and every other route is 403 — reads included", async () => {
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    const saved = process.env["STRUT_HOST_KEYS"];
    process.env["STRUT_HOST_KEYS"] = "sphinx:host-key, bad entry";
    try {
      const routes = everyRoute(strut).filter((r) => !openToAnyone(r));
      // plans/jamie-in-tribes.md §5.1: a turn of its own conversation, read
      // back, the proposals there read (by id, listed, the feed: its own
      // only) and decided, and who it is and its places (§5.4); and an
      // app's tools its hosts: lets it call (plans/people-and-hosts.md §3).
      const allowed = ["POST /workflows/x/run", "GET /conversations/item", "GET /proposals", "GET /proposals/changes", "GET /proposals/x", "POST /proposals/x/decide", "PUT /hosts/me", "GET /hosts/places", "DELETE /hosts/places/x", "POST /mcp"];
      for (const r of allowed) assert.ok(routes.includes(r), r);
      const host = { authorization: "Bearer host-key", "x-strut-account": `sphinx:02${"ab".repeat(32)}`, "content-type": "application/json" };
      for (const route of routes) {
        const [method, path] = route.split(" ") as [string, string];
        const write = method !== "GET" && method !== "HEAD";
        const res = await strut.app.request(path, { method, headers: host, ...(write ? { body: "{}" } : {}) });
        const text = res.status === 403 ? await res.text() : (await res.body?.cancel(), "");
        if (allowed.includes(route)) assert.ok(res.status !== 401 && !text.includes("forbidden: a host key"), `${route} → ${res.status} ${text}`);
        else assert.equal(res.status, 403, route);
      }
      // Not the deployment key's equal, and not a host's without its entry.
      assert.equal((await strut.app.request("/hosts/places", { headers: auth.headers })).status, 403, "a host's route: the key is no host");
      assert.equal((await strut.app.request("/workflows", { headers: { authorization: "Bearer entry" } })).status, 401);
      process.env["STRUT_HOST_KEYS"] = "";
      assert.equal((await strut.app.request("/conversations/item?id=host/sphinx/x", { headers: host })).status, 401, "unset, it opens nothing");
    } finally {
      if (saved === undefined) delete process.env["STRUT_HOST_KEYS"];
      else process.env["STRUT_HOST_KEYS"] = saved;
    }
  });

  it("a workflow key passes its own workflow's launch and run read, and every other route is 403 — reads included, dev mode too", async () => {
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    await strut.workspace.publishWorkflow("x", "v1", { steps: [{ id: "g", type: "log", config: { message: "hi" } }] });
    const minted = await strut.app.request("/workflows/x/keys", { method: "POST", headers: auth.headers });
    assert.equal(minted.status, 201);
    const { key } = (await minted.json()) as { key: string };
    const routes = everyRoute(strut).filter((r) => !openToAnyone(r));
    const allowed = ["POST /workflows/x/run", "GET /workflows/x/runs/x"];
    for (const r of allowed) assert.ok(routes.includes(r), r);
    const keyed = { authorization: `Bearer ${key}`, "content-type": "application/json" };
    for (const route of routes) {
      const [method, path] = route.split(" ") as [string, string];
      const write = method !== "GET" && method !== "HEAD";
      const res = await strut.app.request(path, { method, headers: keyed, ...(write ? { body: "{}" } : {}) });
      const text = res.status === 403 ? await res.text() : (await res.body?.cancel(), "");
      if (allowed.includes(route)) assert.ok(res.status !== 401 && !text.includes("forbidden: a workflow key"), `${route} → ${res.status} ${text}`);
      else assert.equal(res.status, 403, route);
    }
    // Another workflow's launch and run, and its own by another version: 403.
    for (const [method, path] of [["POST", "/workflows/y/run"], ["GET", "/workflows/y/runs/r1"], ["POST", "/workflows/x/v1/run"], ["GET", "/workflows/x%2Fy/runs/r1"]] as const) {
      assert.equal((await strut.app.request(path, { method, headers: keyed, ...(method === "POST" ? { body: "{}" } : {}) })).status, 403, `${method} ${path}`);
    }
    // As `?key=` it is no key at all; and with no deployment key it is still narrow.
    assert.equal((await strut.app.request(`/workflows/x/runs/r1?key=${encodeURIComponent(key)}`)).status, 401);
    delete process.env["STRUT_API_KEY"];
    assert.equal((await strut.app.request("/workflows", { headers: keyed })).status, 403, "dev mode: still the key's two routes");
    assert.equal((await strut.app.request("/workflows", {})).status, 200, "dev mode: open to the rest");
  });

  it("a member's session (a ticket with no role) passes the routes strut's page calls to show an app, and every other route is 403 — reads included", async () => {
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    const { cookie, session } = await signInAs(strut, "ada-1");
    assert.equal(session.role, "member", "no role is a member");
    // Open to anyone, a member included, as they are today.
    const routes = everyRoute(strut).filter((r) => !openToAnyone(r));
    // plans/member-rights.md "What a member's session opens", and the brand
    // the app is shown in.
    const allowed = [
      "GET /auth/session",
      "GET /apps",
      "GET /apps/x/versions",
      "GET /apps/x/x/files",
      "GET /apps/x/x/files/x",
      "GET /brand",
      "GET /rate",
      "POST /mcp",
      "GET /mcp", // 405: the page's MCP client asks for a stream once
      "DELETE /mcp",
      "POST /apps/x/channel-ticket",
      "GET /artifacts/x",
      "GET /artifacts/x/x",
      "GET /jobs/x/files",
      "GET /jobs/x/files/x",
      "GET /jobs/x/urls",
      "GET /jobs/x/artifact-edits",
      "POST /jobs/x/artifact-edits",
      "GET /link-preview",
    ];
    for (const r of allowed) assert.ok(routes.includes(r), r);
    assert.equal(routes.filter((r) => allowed.includes(r)).length, 19);
    assert.ok(routes.length > 100, `swept ${routes.length} routes`);
    assert.ok(routes.includes("GET /host/mounted") && routes.includes("POST /host/mounted"));
    for (const route of routes) {
      const [method, path] = route.split(" ") as [string, string];
      const write = method !== "GET" && method !== "HEAD";
      const res = await strut.app.request(path, {
        method,
        headers: { cookie, "x-strut-ui": "1", "content-type": "application/json", accept: "application/json, text/event-stream" },
        ...(write ? { body: "{}" } : {}),
      });
      await res.body?.cancel(); // a stream route answers at once and tails
      if (allowed.includes(route)) assert.ok(res.status !== 401 && res.status !== 403, `${route} → ${res.status}`);
      else assert.equal(res.status, 403, route);
    }
    // Anyone's launch is a member's too: open, and nothing is runnable here.
    for (const path of ["/public/workflows/x/run", "/public/workflows/x/runs/x/cancel"]) {
      assert.equal((await strut.app.request(path, { method: "POST", headers: { cookie, "x-strut-ui": "1", "content-type": "application/json" }, body: "{}" })).status, 404, path);
    }
    // An app's name is one segment, `/` encoded: it is still the app's route.
    assert.equal((await strut.app.request("/apps/acme%2Fnone/versions", { headers: { cookie } })).status, 404, "past the gate: no such app");
    assert.equal((await strut.app.request("/apps/acme%2Fnone", { headers: { cookie } })).status, 403);
    // The CSRF rules hold for a member as for anyone: a write, or a file
    // read, on the cookie alone is no session at all.
    assert.equal((await strut.app.request("/mcp", { method: "POST", headers: { cookie } })).status, 401);
    assert.equal((await strut.app.request("/artifacts/r1", { headers: { cookie } })).status, 401);
    // /health tells a member nothing, the dictation socket does not take its cookie.
    assert.deepEqual(await (await strut.app.request("/health", { headers: { cookie } })).json(), { ok: true });
    assert.equal(apiKeyMatches(undefined, undefined, cookie), false);
    // Beside a member's cookie, the key is the key and the peer key a peer.
    assert.equal((await strut.app.request("/workflows", { headers: { cookie, ...auth.headers } })).status, 200);
    assert.equal((await strut.app.request("/host/mounted", { method: "POST", headers: { cookie, "x-strut-ui": "1", ...auth.headers } })).status, 200);
    process.env["STRUT_PEER_KEY"] = PEER;
    assert.equal((await strut.app.request("/workflows", { headers: { cookie, authorization: `Bearer ${PEER}` } })).status, 200, "a peer reads");
    assert.equal((await strut.app.request("/secrets/X", { method: "PUT", headers: { cookie, "x-strut-ui": "1", authorization: `Bearer ${PEER}`, "content-type": "application/json" }, body: "{}" })).status, 403);
  });

  it("a visitor's session (plans/app-repos.md §5.1) passes its own routes and nothing else — 403 on every other, reads included, as cookie and as bearer", async () => {
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    // A host vouches (`ticket`): the visitor's own cookie, and its token.
    const json = { "content-type": "application/json" };
    const minted = await strut.app.request("/auth/ticket", { method: "POST", headers: { ...json, ...auth.headers }, body: JSON.stringify({ actor: "guest-7", role: "visitor" }) });
    const { ticket } = (await minted.json()) as { ticket: string };
    const traded = await strut.app.request("/auth/session", { method: "POST", headers: { ...json, "x-strut-ui": "1" }, body: JSON.stringify({ ticket }) });
    assert.equal(traded.status, 200);
    const setCookie = traded.headers.get("set-cookie")!;
    assert.match(setCookie, /^strut_visitor=/, "a cookie of its own: never the operator's session");
    const cookie = setCookie.split(";")[0]!;
    const got = (await traded.json()) as { actor: string; role: string; token: string; exp: number };
    assert.equal(got.role, "visitor");
    assert.equal(got.actor, "guest-7");
    assert.ok(got.exp > Date.now() + 29 * 86_400_000, "a visitor's session lasts a month");
    // The trap (auth.ts `fullSession`): a visitor's token in the operator's
    // cookie is no session of the key's at all.
    const asOperator = `strut_session=${got.token}`;
    assert.equal(apiKeyMatches(undefined, undefined, asOperator), false);
    assert.equal(apiKeyMatches(undefined, undefined, cookie), false);
    assert.equal((await strut.app.request("/workflows", { headers: { cookie: asOperator } })).status, 401);
    assert.deepEqual(await (await strut.app.request("/health", { headers: { cookie } })).json(), { ok: true });

    const routes = everyRoute(strut).filter((r) => !openToAnyone(r));
    const allowed = ["GET /auth/session", "POST /apps/x/channel-ticket"];
    for (const r of allowed) assert.ok(routes.includes(r), r);
    assert.ok(routes.length > 100, `swept ${routes.length} routes`);
    assert.ok(routes.includes("GET /host/mounted") && routes.includes("POST /mcp") && routes.includes("GET /apps"), "Jamie's door and the apps list are swept");
    for (const creds of [{ cookie, "x-strut-ui": "1" }, { authorization: `Bearer ${got.token}` }, { "x-strut-visitor": got.token }]) {
      for (const route of routes) {
        const [method, path] = route.split(" ") as [string, string];
        const write = method !== "GET" && method !== "HEAD";
        const res = await strut.app.request(path, {
          method,
          headers: { ...creds, "content-type": "application/json", accept: "application/json, text/event-stream" },
          ...(write ? { body: "{}" } : {}),
        });
        await res.body?.cancel();
        if (allowed.includes(route)) assert.ok(res.status !== 401 && res.status !== 403, `${route} → ${res.status}`);
        else assert.equal(res.status, 403, `${route} (${Object.keys(creds).join(", ")})`);
      }
    }
    // Who it is, as cookie and as bearer alike.
    for (const headers of [{ cookie }, { authorization: `Bearer ${got.token}` }]) {
      assert.deepEqual(await (await strut.app.request("/auth/session", { headers })).json(), { actor: "guest-7", exp: got.exp, role: "visitor" });
    }
    // A channel ticket: a public app's alone — nothing is public here.
    assert.equal((await strut.app.request("/apps/x/channel-ticket", { method: "POST", headers: { authorization: `Bearer ${got.token}`, ...json }, body: JSON.stringify({ version: "v1" }) })).status, 403);
    // The cookie keeps the CSRF rules: a write on it alone is no session.
    assert.equal((await strut.app.request("/apps/x/channel-ticket", { method: "POST", headers: { cookie, ...json }, body: "{}" })).status, 401);
    // Signing out clears the visitor's cookie, and only it.
    const out = await strut.app.request("/visitors/session", { method: "DELETE", headers: { cookie } });
    assert.equal(out.status, 204);
    assert.match(out.headers.get("set-cookie") ?? "", /^strut_visitor=; .*Max-Age=0/);
    // Beside a visitor's, the key is the key.
    assert.equal((await strut.app.request("/workflows", { headers: { authorization: `Bearer ${KEY}`, cookie } })).status, 200);
  });

  it("roles: an admin's session is the key's equal, a bad role is a 400, a member cannot mint a ticket, and /mcp gives a member step_run alone", async () => {
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    const json = { "content-type": "application/json" };

    // A bad role is refused; nothing is minted.
    for (const role of ["owner", "Admin", "", 7, true, ["admin"]]) {
      const res = await strut.app.request("/auth/ticket", { method: "POST", headers: { ...json, ...auth.headers }, body: JSON.stringify({ actor: "ada-1", role }) });
      assert.equal(res.status, 400, JSON.stringify(role));
      assert.match(((await res.json()) as { error: string }).error, /role must be "admin", "member" or "visitor"/);
    }

    // An admin: GET /auth/session says so, and every route the key opens it opens.
    const admin = await signInAs(strut, "eve-1", "admin");
    assert.equal(admin.session.role, "admin");
    assert.deepEqual(await (await strut.app.request("/auth/session", { headers: { cookie: admin.cookie } })).json(), admin.session);
    assert.ok("dataDir" in ((await (await strut.app.request("/health", { headers: { cookie: admin.cookie } })).json()) as object));
    assert.equal(apiKeyMatches(undefined, undefined, admin.cookie), true, "the dictation socket takes an admin's cookie");
    const swept = everyRoute(strut).filter((r) => !/^(?:GET|POST|DELETE) \/auth\/session$/.test(r) && r !== "POST /drain" && r !== "PUT /drain");
    for (const route of swept) {
      const [method, path] = route.split(" ") as [string, string];
      const write = method !== "GET" && method !== "HEAD";
      const ask = async (headers: Record<string, string>) => {
        const res = await strut.app.request(path, { method, headers: { ...json, accept: "application/json, text/event-stream", ...headers }, ...(write ? { body: "{}" } : {}) });
        await res.body?.cancel();
        return res.status;
      };
      const asAdmin = await ask({ cookie: admin.cookie, "x-strut-ui": "1" });
      if (asAdmin === 401 || asAdmin === 403) assert.equal(await ask(auth.headers), asAdmin, `${route}: the key is refused too`);
    }
    // The key login names no role and stays full.
    const keyLogin = await strut.app.request("/auth/session", { method: "POST", headers: json, body: JSON.stringify({ key: KEY, actor: "op-1" }) });
    assert.equal(((await keyLogin.json()) as { role?: string }).role, undefined);
    assert.equal((await strut.app.request("/secrets", { headers: { cookie: keyLogin.headers.get("set-cookie")!.split(";")[0]! } })).status, 200);

    // A member: `member` said outright is the same as none.
    const member = await signInAs(strut, "ada-1", "member");
    assert.equal(member.session.role, "member");
    const ui = { cookie: member.cookie, "x-strut-ui": "1" };
    assert.equal((await strut.app.request("/auth/ticket", { method: "POST", headers: { ...json, ...ui }, body: JSON.stringify({ actor: "ada-1", role: "admin" }) })).status, 403, "a member never mints an admin");
    assert.equal((await strut.app.request("/peers/tokens", { method: "POST", headers: { ...json, ...ui }, body: JSON.stringify({ actor: "ada-1" }) })).status, 403);
    assert.deepEqual(await (await strut.app.request("/auth/session", { headers: { cookie: member.cookie } })).json(), member.session);

    // /mcp: an admin gets the assistant set, a member step_run alone.
    const tools = async (headers: Record<string, string>) => {
      const res = await strut.app.request("/mcp", {
        method: "POST",
        headers: { ...json, accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      return [...text.matchAll(/"name":"([a-z_]+)"/g)].map((m) => m[1]!);
    };
    const memberTools = new Set(await tools(ui));
    assert.ok(memberTools.has("step_run"));
    for (const name of ["ask_workflow_builder", "list_workflows", "run_workflow", "create_workflow"]) assert.ok(!memberTools.has(name), name);
    assert.ok((await tools({ cookie: admin.cookie, "x-strut-ui": "1" })).includes("ask_workflow_builder"));

    // A ticket from before roles (no `role` claim) signs a member in.
    const payload = Buffer.from(JSON.stringify({ actor: "old-1", exp: Date.now() + 60_000, jti: randomUUID() })).toString("base64url");
    const mac = createHmac("sha256", KEY).update(`ticket:${payload}`).digest("base64url");
    const old = await strut.app.request("/auth/session", { method: "POST", headers: { ...json, "x-strut-ui": "1" }, body: JSON.stringify({ ticket: `strut-ticket.${payload}.${mac}` }) });
    assert.equal(old.status, 200);
    assert.equal(((await old.json()) as { role?: string }).role, "member");
    // A session cookie claiming a role strut does not know is no session.
    const forged = sessionToken({ actor: "x", exp: Date.now() + 60_000, role: "owner" as never })!;
    assert.equal((await strut.app.request("/apps", { headers: { cookie: `strut_session=${forged}` } })).status, 401);
    // The app list is never cached: the UI reads it again after each change.
    const listedApps = await strut.app.request("/apps", { headers: { cookie: admin.cookie, "x-strut-ui": "1" } });
    assert.equal(listedApps.status, 200);
    assert.equal(listedApps.headers.get("cache-control"), null);
  });

  it("the key opens them, as a Bearer header or as ?key=; unset, everything is open", async () => {
    const strut = await boot();
    const reads = ["/workflows", "/steps", "/runs/active", "/artifacts/123", "/host/mounted"];
    for (const path of reads) assert.equal((await strut.app.request(path)).status, 200, `dev mode: ${path}`);
    process.env["STRUT_API_KEY"] = KEY;
    for (const path of reads) {
      assert.equal((await strut.app.request(path, auth)).status, 200, path);
      assert.equal((await strut.app.request(`${path}?key=${KEY}`)).status, 200, `${path}?key=`);
      assert.equal((await strut.app.request(`${path}?key=nope`)).status, 401, `${path}?key=nope`);
    }
  });

  it("a run's file token opens that run's files, the way a link carries it — and nothing else", async () => {
    const strut = await boot();
    const artifacts = (strut.services as { artifacts: { write(r: string, p: string, c: string): Promise<string> } }).artifacts;
    await artifacts.write("run-1", "page.html", "<script>document.title = 'ran'</script>");
    await artifacts.write("run-2", "other.txt", "other");
    await mkdir(join(tempDir, "ws", "jobs", "j1"), { recursive: true });
    await writeFile(join(tempDir, "ws", "jobs", "j1", "plan.md"), "# plan");

    // Dev mode: the listing has no token — there is nothing to attenuate.
    const open = (await (await strut.app.request("/artifacts/run-1")).json()) as Record<string, unknown>;
    assert.equal("token" in open, false);

    process.env["STRUT_API_KEY"] = KEY;
    const listed = (await (await strut.app.request("/artifacts/run-1", auth)).json()) as { files: string[]; token: string };
    assert.deepEqual(listed.files, ["page.html"]);
    assert.match(listed.token, /^[A-Za-z0-9_-]{43}$/);
    const t = encodeURIComponent(listed.token);
    const status = async (path: string, method = "GET") => (await strut.app.request(path, { method })).status;

    // The token opens the run's listing and files, no key.
    assert.equal(await status(`/artifacts/run-1?t=${t}`), 200);
    const page = await strut.app.request(`/artifacts/run-1/page.html?t=${t}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-security-policy"), "sandbox allow-scripts");

    // The key opens the same file, but a key in a URL must never meet a script.
    const keyed = await strut.app.request(`/artifacts/run-1/page.html?key=${KEY}`);
    assert.equal(keyed.status, 200);
    assert.equal(keyed.headers.get("content-security-policy"), "sandbox");

    // Nothing else: another run, a non-file route, a write, a token in the
    // key's place, a tampered one.
    assert.equal(await status(`/artifacts/run-2/other.txt?t=${t}`), 401);
    assert.equal(await status(`/artifacts/run-2?t=${t}`), 401);
    assert.equal(await status(`/workflows?t=${t}`), 401);
    assert.equal(await status(`/workflows/x/runs/run-1/events?t=${t}`), 401);
    assert.equal(await status(`/artifacts/run-1/page.html?t=${t}`, "DELETE"), 401);
    assert.equal(await status(`/artifacts/run-1/page.html?key=${t}`), 401);
    assert.equal(await status(`/artifacts/run-1/page.html?t=${t.slice(0, -1)}${t.endsWith("A") ? "B" : "A"}`), 401);
    assert.equal(await status("/artifacts/run-1/page.html"), 401);

    // A job's files the same way, with the job's own token.
    const job = (await (await strut.app.request("/jobs/j1/files", auth)).json()) as { files: string[]; token: string };
    assert.deepEqual(job.files, ["plan.md"]);
    assert.notEqual(job.token, listed.token);
    const jt = encodeURIComponent(job.token);
    assert.equal(await status(`/jobs/j1/files?t=${jt}`), 200);
    assert.equal(await status(`/jobs/j1/files/plan.md?t=${jt}`), 200);
    assert.equal(await status(`/jobs/j1/files/plan.md?t=${t}`), 401);
    assert.equal(await status(`/artifacts/run-1/page.html?t=${jt}`), 401);
    assert.equal(await status(`/artifacts/j1?t=${jt}`), 401); // a run named like the job is another scope
  });

  it("a file is streamed: its length, a range of it for a download that resumes, a folder and a missing file 404", async () => {
    const strut = await boot();
    const artifacts = (strut.services as { artifacts: { write(r: string, p: string, c: string): Promise<string> } }).artifacts;
    await artifacts.write("run-1", "data.bin", "0123456789");
    await mkdir(join(tempDir, "ws", "jobs", "j1", "exports"), { recursive: true });
    await writeFile(join(tempDir, "ws", "jobs", "j1", "exports", "part.zip"), "0123456789");

    for (const path of ["/artifacts/run-1/data.bin", "/jobs/j1/files/exports/part.zip"]) {
      const whole = await strut.app.request(path);
      assert.equal(whole.status, 200, path);
      assert.equal(whole.headers.get("content-length"), "10");
      assert.equal(whole.headers.get("accept-ranges"), "bytes");
      assert.equal(whole.headers.get("content-security-policy"), "sandbox");
      assert.equal(await whole.text(), "0123456789");

      const rest = await strut.app.request(path, { headers: { range: "bytes=6-", "if-range": whole.headers.get("etag")! } });
      assert.equal(rest.status, 206, path);
      assert.equal(rest.headers.get("content-range"), "bytes 6-9/10");
      assert.equal(await rest.text(), "6789");

      const head = await strut.app.request(path, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-length"), "10");
      assert.equal((await strut.app.request(path, { headers: { range: "bytes=10-" } })).status, 416);
    }
    assert.equal((await strut.app.request("/jobs/j1/files/exports")).status, 404);
    assert.equal((await strut.app.request("/jobs/j1/files/exports/nope.zip")).status, 404);
    assert.equal((await strut.app.request("/artifacts/run-1/nope.bin")).status, 404);
    assert.equal((await strut.app.request("/artifacts/run-1/..%2f..%2fsecrets.json")).status, 400);
  });

  it("behind a host's gate — no API key, the secret key set — strut still signs, and judges every ?t= itself", async () => {
    const savedSecret = process.env["STRUT_SECRET_KEY"];
    process.env["STRUT_SECRET_KEY"] = "lab-secret";
    try {
      const strut = await boot();
      const artifacts = (strut.services as { artifacts: { write(r: string, p: string, c: string): Promise<string> } }).artifacts;
      await artifacts.write("run-1", "page.html", "<script>1</script>");

      // The gate is open (no API key): a bare read serves — with no script,
      // since whatever let it in may be in its URL.
      const bare = await strut.app.request("/artifacts/run-1/page.html");
      assert.equal(bare.status, 200);
      assert.equal(bare.headers.get("content-security-policy"), "sandbox");

      // The listing mints a token under the secret key, which opens the
      // file WITH script; a token strut cannot vouch for is refused though
      // the gate is open — what lets a host hand `?t=` reads through.
      const listed = (await (await strut.app.request("/artifacts/run-1")).json()) as { token: string };
      assert.match(listed.token, /^[A-Za-z0-9_-]{43}$/);
      const t = encodeURIComponent(listed.token);
      const page = await strut.app.request(`/artifacts/run-1/page.html?t=${t}`);
      assert.equal(page.status, 200);
      assert.equal(page.headers.get("content-security-policy"), "sandbox allow-scripts");
      assert.equal((await strut.app.request("/artifacts/run-1/page.html?t=nope")).status, 401);
      assert.equal((await strut.app.request(`/artifacts/run-2/page.html?t=${t}`)).status, 401);
      assert.equal((await strut.app.request("/artifacts/run-1?t=nope")).status, 401);
      assert.equal((await strut.app.request("/jobs/j1/files?t=nope")).status, 401);

      // With no secret at all nothing is minted and every ?t= is refused;
      // the bare read still serves.
      delete process.env["STRUT_SECRET_KEY"];
      const open = (await (await strut.app.request("/artifacts/run-1")).json()) as Record<string, unknown>;
      assert.equal("token" in open, false);
      assert.equal((await strut.app.request(`/artifacts/run-1/page.html?t=${t}`)).status, 401);
      assert.equal((await strut.app.request("/artifacts/run-1/page.html")).status, 200);
    } finally {
      if (savedSecret === undefined) delete process.env["STRUT_SECRET_KEY"];
      else process.env["STRUT_SECRET_KEY"] = savedSecret;
    }
  });

  it("the UI's own files and a bare /health are all that is served without it", async () => {
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    for (const path of ["/", "/?wf=a&run=1", "/index.html"]) {
      const page = await strut.app.request(path);
      assert.equal(page.status, 200, path);
      assert.match(await page.text(), /the strut ui/, path);
    }
    const bundle = await strut.app.request("/assets/app.js");
    assert.equal(bundle.status, 200);
    assert.match(await bundle.text(), /the bundle/);

    assert.deepEqual(await (await strut.app.request("/health")).json(), { ok: true });
    const health = (await (await strut.app.request("/health", auth)).json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(health).sort(), ["dataDir", "ok", "stepCount", "workspace"]);
    assert.deepEqual(health["workspace"], { backend: "fs" });
  });

  it("the UI is framed only by strut and the host a live ticket named (frame-ancestors), which the session it buys keeps; a page that only names embed_origin gets strut alone", async () => {
    // A page with a <head>, as the real build's, for the meta.
    const ui = "<!doctype html><html><head><title>strut</title></head><body>the strut ui</body></html>";
    await writeFile(join(tempDir, "dist", "index.html"), ui);
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    const json = { "content-type": "application/json" };
    const BOX = "https://box.test";
    /** What a request for the UI's page is told: its frame-ancestors (null:
     *  none), the origin the page's meta vouches for (null: no meta). */
    const page = async (query: string, headers: Record<string, string> = {}) => {
      const res = await strut.app.request(`/${query}`, { headers });
      assert.equal(res.status, 200, query);
      const html = await res.text();
      assert.match(html, /the strut ui/);
      return {
        frame: res.headers.get("content-security-policy"),
        meta: html.match(/<meta name="strut-embed-origin" content="([^"]*)" \/>/)?.[1] ?? null,
        cache: res.headers.get("cache-control"),
      };
    };
    const mint = async (actor = "evan-1", role = "member") =>
      ((await (await strut.app.request("/auth/ticket", { method: "POST", headers: { ...json, ...auth.headers }, body: JSON.stringify({ actor, role }) })).json()) as { ticket: string }).ticket;
    const trade = (body: Record<string, unknown>) => strut.app.request("/auth/session", { method: "POST", headers: { ...json, "x-strut-ui": "1" }, body: JSON.stringify(body) });

    // Strut's own UI, opened directly: framed by strut alone, the page told of no host.
    assert.deepEqual(await page(""), { frame: "frame-ancestors 'self'", meta: "", cache: "no-store" });
    assert.deepEqual(await page("?wf=a&run=1"), { frame: "frame-ancestors 'self'", meta: "", cache: "no-store" });

    // A page that only NAMES a host (a neighbour box framing strut, a crafted
    // link) gets nothing: no ticket to name it beside.
    const evil = "?app=x&solo=1&embed_origin=https%3A%2F%2Fevil.test&embed_page=https%3A%2F%2Fevil.test%2Fphish";
    assert.deepEqual(await page(evil), { frame: "frame-ancestors 'self'", meta: "", cache: "no-store" });
    assert.equal((await page(`${evil}&ticket=strut-ticket.forged.forged`)).frame, "frame-ancestors 'self'", "a forged ticket");

    // A host's frame, as stadeum builds it: a ticket its server minted with
    // the key, its own origin beside it. That origin may frame the page, and
    // the page is told it is the host's.
    const ticket = await mint();
    const framed = `?ticket=${encodeURIComponent(ticket)}&app=x&solo=1&embed_origin=${encodeURIComponent(BOX)}&embed_page=${encodeURIComponent(`${BOX}/apps/x`)}`;
    assert.deepEqual(await page(framed), { frame: `frame-ancestors 'self' ${BOX}`, meta: BOX, cache: "no-store" });
    // Looking does not spend it, and an origin that is not bare is none.
    assert.equal((await page(`?ticket=${encodeURIComponent(ticket)}&embed_origin=${encodeURIComponent(`${BOX}/path`)}`)).frame, "frame-ancestors 'self'");
    assert.equal((await page(`?ticket=${encodeURIComponent(ticket)}&embed_origin=javascript%3Aalert(1)`)).meta, "");

    // The page trades it with the origin it was told; the session keeps it,
    // so a later load (a reload: the cookie, no ticket) is framed by the same
    // host — whatever another embed_origin on the address says.
    const traded = await trade({ ticket, embed_origin: BOX });
    assert.equal(traded.status, 200);
    assert.equal(((await traded.json()) as { embedOrigin?: string }).embedOrigin, BOX);
    const cookie = traded.headers.get("set-cookie")!.split(";")[0]!;
    assert.deepEqual(await page("?app=x&solo=1", { cookie }), { frame: `frame-ancestors 'self' ${BOX}`, meta: BOX, cache: "no-store" });
    assert.deepEqual(await page(evil, { cookie }), { frame: `frame-ancestors 'self' ${BOX}`, meta: BOX, cache: "no-store" });
    assert.equal(((await (await strut.app.request("/auth/session", { headers: { cookie } })).json()) as { embedOrigin?: string }).embedOrigin, BOX);
    // Spent, the ticket names nothing more: the session (here, none) decides.
    assert.equal((await page(framed)).frame, "frame-ancestors 'self'");

    // A ticket traded with no origin (a host that loads strut top-level) and
    // the key login make sessions no host frames.
    const plain = (await trade({ ticket: await mint() })).headers.get("set-cookie")!.split(";")[0]!;
    assert.equal((await page("", { cookie: plain })).frame, "frame-ancestors 'self'");
    assert.equal((await trade({ ticket: await mint(), embed_origin: "https://box.test/x" })).status, 200, "an origin that is not bare is dropped, the sign-in stands");
    const keyLogin = (await trade({ key: KEY })).headers.get("set-cookie")!.split(";")[0]!;
    assert.equal((await page("", { cookie: keyLogin })).frame, "frame-ancestors 'self'");

    // A visitor's page of a public app is anyone's to frame (an index's
    // store frames it from another server); it is still told no host.
    assert.deepEqual(await page("?app=x&solo=1&public=1"), { frame: null, meta: "", cache: "no-store" });
    assert.equal((await page("?app=x&public=1")).frame, "frame-ancestors 'self'", "not alone: it may be the shell");

    // The host's sign-in page, for a person with no session: named only when set, and only an http(s) URL.
    const signIn = async () => (await (await strut.app.request("/")).text()).match(/<meta name="strut-sign-in" content="([^"]*)" \/>/)?.[1] ?? null;
    try {
      assert.equal(await signIn(), null);
      process.env["STRUT_SIGN_IN_URL"] = `${BOX}/strut?a=1&b=2`;
      assert.equal(await signIn(), `${BOX}/strut?a=1&amp;b=2`);
      process.env["STRUT_SIGN_IN_URL"] = "javascript:alert(1)";
      assert.equal(await signIn(), null);
    } finally {
      delete process.env["STRUT_SIGN_IN_URL"];
    }

    // No key: no session to ride, no ticket to trust — the page as it was.
    delete process.env["STRUT_API_KEY"];
    const open = await strut.app.request(`/${framed}`);
    assert.equal(open.headers.get("content-security-policy"), null);
    assert.equal(await open.text(), ui);
  });

  it("no path under the UI's prefix reaches a route: /assets/../secrets, as the wire carries it", async () => {
    const strut = await boot();
    const put = await strut.app.request("/secrets/PROBE", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: "v" }) });
    assert.equal(put.status, 200);
    process.env["STRUT_API_KEY"] = KEY;
    const port = await strut.listen(0, "127.0.0.1");
    const raw = (path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
          let body = "";
          res.on("data", (d) => (body += d));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.end();
      });
    try {
      for (const path of ["/assets/../secrets", "/assets/%2e%2e/secrets", "/assets/..%2fsecrets", "//secrets"]) {
        const res = await raw(path);
        assert.ok(!res.body.includes("PROBE"), `${path} → ${res.status} ${res.body.slice(0, 80)}`);
      }
      assert.equal((await raw("/secrets")).status, 401);
      assert.match((await raw("/secrets", { authorization: `Bearer ${KEY}` })).body, /PROBE/);
    } finally {
      await strut.close();
    }
  });

  it("a key in the query string never reaches the request log", async () => {
    const strut = await boot();
    process.env["STRUT_API_KEY"] = KEY;
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      assert.equal((await strut.app.request(`/artifacts/123?key=${KEY}&x=1`)).status, 200);
    } finally {
      console.log = orig;
    }
    assert.ok(lines.some((l) => l.includes("/artifacts/123?key=…&x=1")), lines.join("\n"));
    assert.ok(!lines.some((l) => l.includes(KEY)));
  });
});

// ── Actors and the principal rule (plans/mothership-cost-control.md §2) ────

describe("a workflow key (src/workflow-keys.ts)", () => {
  const KEY = "wk-deploy-key";
  const PEER = "wk-peer-key";
  const admin = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
  let tempDir: string;
  const saved: Record<string, string | undefined> = {};
  beforeEach(async () => {
    for (const name of ["STRUT_API_KEY", "STRUT_PEER_KEY"]) saved[name] = process.env[name];
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_PEER_KEY"] = PEER;
    tempDir = join(tmpdir(), `strut-workflow-key-${randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
  });
  afterEach(async () => {
    await closeStruts();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  /** A push the way the box's `push-send` does one: the secrets it reads,
   *  who it ran as, and a result per device. */
  const push = defineStep({
    type: "test/push",
    input: z.object({ devices: z.array(z.object({ token: z.string() }).passthrough()), sandbox: z.any() }),
    output: z.any(),
    async run(cfg, ctx: StepContext<StrutCapabilities>) {
      return {
        actor: ctx.actor ?? null,
        principal: ctx.principal ?? null,
        admin: (await isAdmin(ctx)) ?? null,
        sandbox: cfg.sandbox,
        apns: (await ctx.services?.secrets?.get("APNS_KEY")) ?? null,
        owners: (await ctx.services?.secrets?.get("OWNERS_TOKEN")) ?? null,
        results: cfg.devices.map((d) => ({ token: d.token, status: d.token === "dead" ? "invalid_token" : "sent" })),
      };
    },
  });
  const PUSH_SEND = [
    "params:",
    "  apnsSandbox: false",
    "steps:",
    "  - id: send",
    "    type: test/push",
    "    config:",
    '      devices: "{{ input.devices }}"',
    '      sandbox: "{{ params.apnsSandbox }}"',
  ].join("\n");

  const boot = async () => {
    const store = new MemoryRunStore();
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      registry: await createRegistry([push]),
      store,
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false,
      orchestrator: false, builder: false,
      systemWorkflows: false,
      browserWorkflows: false, journeyWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
    await strut.workspace.publishWorkflow("push-send", "v1", PUSH_SEND);
    await strut.workspace.publishWorkflow("other", "v1", PUSH_SEND);
    const call = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
      const res = await strut.app.request(path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, json: (await res.json().catch(() => null)) as any };
    };
    return { strut, store, call };
  };
  /** The mixer's request (stakwork/sphinx mixer/src/push_workflow.rs): the
   *  key as both headers, one device, `params.apnsSandbox`. */
  const mixerBody = (token: string) => ({
    input: { devices: [{ token, platform: "auto" }], topic: "", title: "Peel", body: "You have new messages", data: { child: "02ab" }, badge: 1, mutableContent: true, dataPlacement: "custom_data", dryRun: false, removeInvalid: false, fcmMode: "data" },
    params: { apnsSandbox: true },
  });
  const mixer = (key: string) => ({ authorization: `Bearer ${key}`, "x-api-token": key, "content-type": "application/json" });
  /** Poll as the mixer does, until the run is done. */
  const poll = async (call: Awaited<ReturnType<typeof boot>>["call"], key: string, runId: string) => {
    for (let i = 0; i < 300; i++) {
      const res = await call("GET", `/workflows/push-send/runs/${runId}`, mixer(key));
      if (res.status === 200 && ["success", "error", "cancelled"].includes(res.json.status)) return res.json;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`run ${runId} never finished`);
  };

  it("starts its workflow the way the mixer calls it, reads the run back, and the run gets what a deployment key's launch gets", async () => {
    const { call, store } = await boot();
    assert.equal((await call("PUT", "/workflows/push-send/owner", admin, { owner: "evan-1" })).status, 200);
    assert.equal((await call("PUT", "/secrets/APNS_KEY", admin, { value: "apns-p8" })).status, 200);
    assert.equal((await call("PUT", "/actors/evan-1/secrets/OWNERS_TOKEN", admin, { value: "owner-only" })).status, 200);

    // The deployment key's launch, with no actor, as the mixer made it before.
    const before = await call("POST", "/workflows/push-send/run", mixer(KEY), mixerBody("dead"));
    assert.equal(before.status, 202);
    const full = await poll(call, KEY, before.json.runId);

    // Minted by the deployment key: shown once.
    const minted = await call("POST", "/workflows/push-send/keys", admin);
    assert.equal(minted.status, 201);
    const { key, id } = minted.json as { key: string; id: string };
    assert.deepEqual(Object.keys(minted.json).sort(), ["createdAt", "id", "key", "workflow"]);

    // The mixer's call, unchanged; an `x-strut-actor` beside the key names nobody.
    const launched = await call("POST", "/workflows/push-send/run", { ...mixer(key), "x-strut-actor": "mallory-9" }, mixerBody("dead"));
    assert.equal(launched.status, 202);
    assert.equal(typeof launched.json.runId, "string");
    const run = await poll(call, key, launched.json.runId);
    assert.equal(run.status, "success");
    // The same secrets, as nobody; and where the key's launch says nothing
    // of who is an admin, the workflow key's says: not one.
    assert.equal(full.output.admin, null);
    assert.deepEqual(run.output, { ...full.output, admin: false, sandbox: true });
    assert.deepEqual(run.output, { actor: null, principal: "evan-1", admin: false, sandbox: true, apns: "apns-p8", owners: "owner-only", results: [{ token: "dead", status: "invalid_token" }] });
    const start = (await store.getRunEvents("push-send", launched.json.runId)).find((e) => e.type === "run.start")!;
    assert.equal(start.workflowKey, id);
    assert.equal(start.actor, undefined);
    assert.equal(start.origin, undefined);

    // It reads the runs it started, and no other: not the deployment key's, not another key's.
    assert.equal((await call("GET", `/workflows/push-send/runs/${before.json.runId}`, mixer(key))).status, 404);
    assert.equal((await call("GET", "/workflows/push-send/runs/nope", mixer(key))).status, 404);
    const second = ((await call("POST", "/workflows/push-send/keys", admin)).json as { key: string }).key;
    assert.equal((await call("GET", `/workflows/push-send/runs/${launched.json.runId}`, mixer(second))).status, 404);
    assert.equal((await call("GET", `/workflows/push-send/runs/${launched.json.runId}`, mixer(KEY))).status, 200, "the deployment key reads every run");

    // The workflow as published: `input` and `params` alone.
    for (const extra of [{ callback: { url: "https://example.com/hook" } }, { runId: "mine" }, { settings: {} }, { paramOverrides: {} }, { job: "j1" }, { mcp: [] }, { wake: true }]) {
      const refused = await call("POST", "/workflows/push-send/run", mixer(key), { ...mixerBody("t1"), ...extra });
      assert.equal(refused.status, 403, JSON.stringify(extra));
      assert.match(refused.json.error, /input and params alone — drop /);
    }
    // And only its own workflow, and only those two routes.
    assert.equal((await call("POST", "/workflows/other/run", mixer(key), mixerBody("t1"))).status, 403);
    assert.equal((await call("GET", "/workflows/push-send/runs", mixer(key))).status, 403);
    assert.equal((await call("GET", `/workflows/push-send/runs/${launched.json.runId}/events`, mixer(key))).status, 403);
    assert.equal((await call("GET", "/workflows/push-send/keys", mixer(key))).status, 403);
  });

  it("only the deployment key's equal mints, lists and revokes, and a revoked key opens nothing", async () => {
    const { call } = await boot();
    const minted = (await call("POST", "/workflows/push-send/keys", admin)).json as { key: string; id: string; createdAt: string };
    const other = (await call("POST", "/workflows/other/keys", admin)).json as { id: string };
    assert.equal((await call("POST", "/workflows/missing/keys", admin)).status, 404);

    // Listed by workflow, never with the key.
    const listed = await call("GET", "/workflows/push-send/keys", admin);
    assert.deepEqual(listed.json, [{ id: minted.id, workflow: "push-send", createdAt: minted.createdAt }]);

    // A peer reads every route, but not these; it posts none of them.
    const peer = { authorization: `Bearer ${PEER}`, "content-type": "application/json" };
    assert.equal((await call("GET", "/workflows/push-send/keys", peer)).status, 403);
    assert.equal((await call("POST", "/workflows/push-send/keys", peer)).status, 403);
    assert.equal((await call("DELETE", `/workflows/push-send/keys/${minted.id}`, peer)).status, 403);
    assert.equal((await call("POST", "/workflows/push-send/keys", mixer(minted.key))).status, 403);
    assert.equal((await call("POST", "/workflows/push-send/keys", {})).status, 401);

    // Revoked: at once, under its own workflow alone.
    assert.equal((await call("DELETE", `/workflows/push-send/keys/${other.id}`, admin)).status, 404);
    assert.equal((await call("DELETE", `/workflows/push-send/keys/${minted.id}`, admin)).status, 204);
    assert.equal((await call("POST", "/workflows/push-send/run", mixer(minted.key), mixerBody("t1"))).status, 401);
    assert.equal((await call("DELETE", `/workflows/push-send/keys/${minted.id}`, admin)).status, 404);
    assert.deepEqual((await call("GET", "/workflows/push-send/keys", admin)).json, []);
  });
});

describe("actors and the principal rule", () => {
  let tempDir: string;
  let savedKey: string | undefined;
  beforeEach(async () => {
    savedKey = process.env["STRUT_API_KEY"];
    delete process.env["STRUT_API_KEY"];
    tempDir = join(tmpdir(), `strut-actors-${randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
  });
  afterEach(async () => {
    await closeStruts();
    if (savedKey === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = savedKey;
    await rm(tempDir, { recursive: true, force: true });
  });

  /** A step that reports who it ran as. */
  const whoami = defineStep({
    type: "whoami",
    input: z.object({}),
    output: z.any(),
    async run(_cfg, ctx) {
      return { actor: ctx.actor ?? null, principal: ctx.principal ?? null };
    },
  });
  const STEPS = [{ id: "who", type: "whoami", config: {} }];

  const boot = async (o: { resolveActor?: (c: any) => string | undefined } = {}) => {
    const store = new MemoryRunStore();
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      registry: await createRegistry([whoami]),
      store,
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false, // the suite is about the workflows IT publishes
      orchestrator: false, builder: false,
      systemWorkflows: false,
      browserWorkflows: false, journeyWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
      ...(o.resolveActor ? { resolveActor: o.resolveActor } : {}),
    });
    await strut.workspace.publishWorkflow("wf", "v1", { steps: STEPS });
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await strut.app.request(path, {
        method,
        headers: { "content-type": "application/json", ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json().catch(() => null)) as any };
    };
    const finished = async (wf: string, runId: string) => {
      for (let i = 0; i < 300; i++) {
        const s = await store.getRunSummary(wf, runId);
        if (s) return s;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`run ${runId} never finished`);
    };
    const startOf = async (wf: string, runId: string) => (await store.getRunEvents(wf, runId)).find((e) => e.type === "run.start")!;
    return { strut, store, call, finished, startOf };
  };

  it("an HTTP run is billed to the request actor, else to the workflow's owner, else to nobody", async () => {
    const { strut, call, finished, startOf } = await boot({ resolveActor: (c) => c.req.header("x-test-actor") || undefined });
    // Nobody known, no owner → no stamps at all.
    const anon = (await call("POST", "/workflows/wf/run", { input: {} })).json.runId as string;
    assert.deepEqual((await finished("wf", anon)).output, { actor: null, principal: null });
    assert.equal((await startOf("wf", anon)).principal, undefined);

    // The launcher pays for their own run.
    const mine = (await call("POST", "/workflows/wf/run", { input: {} }, { "x-test-actor": "alice-1" })).json.runId as string;
    assert.deepEqual((await finished("wf", mine)).output, { actor: "alice-1", principal: "alice-1" });
    const start = await startOf("wf", mine);
    assert.equal(start.actor, "alice-1");
    assert.equal(start.principal, "alice-1");
    assert.equal((await finished("wf", mine)).principal, "alice-1", "on the summary too");

    // With an owner: an anonymous launch (an automation, say) is the owner's; a launch by someone else is theirs.
    await strut.workspace.setWorkflowOwner("wf", "bob-2");
    const owners = (await call("POST", "/workflows/wf/run", { input: {} })).json.runId as string;
    assert.deepEqual((await finished("wf", owners)).output, { actor: null, principal: "bob-2" });
    const theirs = (await call("POST", "/workflows/wf/run", { input: {} }, { "x-test-actor": "alice-1" })).json.runId as string;
    assert.deepEqual((await finished("wf", theirs)).output, { actor: "alice-1", principal: "alice-1" });
    // strut.run() follows the same rule.
    const r = await strut.run("wf", {}, { actor: "carol-3" });
    assert.deepEqual(r.output, { actor: "carol-3", principal: "carol-3" });
    assert.deepEqual((await strut.run("wf", {})).output, { actor: null, principal: "bob-2" });
    assert.deepEqual((await strut.run("wf", {}, { principal: "dave-4" })).output, { actor: null, principal: "dave-4" });
  });

  it("the default resolver honors x-strut-actor only with a configured, matching deployment key", async () => {
    const { call, finished } = await boot();
    const unkeyed = (await call("POST", "/workflows/wf/run", { input: {} }, { "x-strut-actor": "mallory-9" })).json.runId as string;
    assert.deepEqual((await finished("wf", unkeyed)).output, { actor: null, principal: null }, "no key configured → nothing is honored");

    process.env["STRUT_API_KEY"] = "deploy-key";
    assert.equal((await call("POST", "/workflows/wf/run", { input: {} }, { "x-strut-actor": "mallory-9", authorization: "Bearer nope" })).status, 401);
    const right = (await call("POST", "/workflows/wf/run", { input: {} }, { "x-strut-actor": "hive-user-1", authorization: "Bearer deploy-key" })).json.runId as string;
    assert.deepEqual((await finished("wf", right)).output, { actor: "hive-user-1", principal: "hive-user-1" });
  });

  it("a session stamps its actor on what it launches and publishes; x-strut-actor beside it is ignored", async () => {
    const { strut, call, finished } = await boot();
    process.env["STRUT_API_KEY"] = "deploy-key";
    const res = await call("POST", "/auth/session", { key: "deploy-key", actor: "evan-1" });
    assert.equal(res.status, 200);
    // `call` reads the body; the cookie is on the raw response, so log in once more for it.
    const raw = await strut.app.request("/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "deploy-key", actor: "evan-1" }) });
    const cookie = raw.headers.get("set-cookie")!.split(";")[0]!;
    const ui = { cookie, "x-strut-ui": "1" };
    assert.equal((await call("POST", "/workflows/wf/run", { input: {} }, { cookie })).status, 401, "a launch is a write: the UI header or nothing");
    const mine = (await call("POST", "/workflows/wf/run", { input: {} }, ui)).json.runId as string;
    assert.deepEqual((await finished("wf", mine)).output, { actor: "evan-1", principal: "evan-1" });
    const spoofed = (await call("POST", "/workflows/wf/run", { input: {} }, { ...ui, "x-strut-actor": "mallory-9" })).json.runId as string;
    assert.deepEqual((await finished("wf", spoofed)).output, { actor: "evan-1", principal: "evan-1" }, "the session's actor, not the header's");
    const yaml = "steps:\n  - id: who\n    type: whoami\n";
    assert.equal((await call("POST", "/workflows", { name: "signed", yaml }, ui)).status, 201);
    assert.equal((await strut.workspace.getWorkflowMetadata("signed"))!.owner, "evan-1");
    // A session with no actor stamps nothing.
    const anon = (await strut.app.request("/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "deploy-key" }) })).headers.get("set-cookie")!.split(";")[0]!;
    const nobody = (await call("POST", "/workflows/wf/run", { input: {} }, { cookie: anon, "x-strut-ui": "1" })).json.runId as string;
    assert.deepEqual((await finished("wf", nobody)).output, { actor: null, principal: null });
  });

  it("a sign-in ticket's session launches as the ticket's actor", async () => {
    const { strut, call, finished } = await boot();
    process.env["STRUT_API_KEY"] = "deploy-key";
    const { ticket } = (await call("POST", "/auth/ticket", { actor: "evanfeenstra-cm3k9x", role: "admin" }, { authorization: "Bearer deploy-key" })).json as { ticket: string };
    const raw = await strut.app.request("/auth/session", { method: "POST", headers: { "content-type": "application/json", "x-strut-ui": "1" }, body: JSON.stringify({ ticket }) });
    const cookie = raw.headers.get("set-cookie")!.split(";")[0]!;
    const run = (await call("POST", "/workflows/wf/run", { input: {} }, { cookie, "x-strut-ui": "1", "x-strut-actor": "mallory-9" })).json.runId as string;
    assert.deepEqual((await finished("wf", run)).output, { actor: "evanfeenstra-cm3k9x", principal: "evanfeenstra-cm3k9x" });
  });

  it("a single-step run is the actor's own; a subflow inherits its parent's principal", async () => {
    const { strut, call } = await boot({ resolveActor: (c) => c.req.header("x-test-actor") || undefined });
    const single = await call("POST", "/steps/whoami/run", { config: {} }, { "x-test-actor": "alice-1" });
    assert.deepEqual(single.json.output, { actor: "alice-1", principal: "alice-1" });
    assert.deepEqual((await call("POST", "/steps/whoami/run", { config: {} })).json.output, { actor: null, principal: null });

    await strut.workspace.publishWorkflow("parent", "v1", { steps: [{ id: "child", type: "subflow", config: { workflow: "wf", input: {} } }] });
    await strut.workspace.setWorkflowOwner("parent", "owner-7");
    assert.deepEqual((await strut.run("parent", {})).output, { actor: null, principal: "owner-7" });
  });

  it("the first publish with an actor adopts the workflow; later ones never re-own it; PUT /owner transfers (gated)", async () => {
    const { strut, call } = await boot({ resolveActor: (c) => c.req.header("x-test-actor") || undefined });
    const yaml = "steps:\n  - id: who\n    type: whoami\n";
    // Created without an actor: ownerless.
    await call("POST", "/workflows", { name: "orphan", yaml });
    assert.equal((await strut.workspace.getWorkflowMetadata("orphan"))!.owner, undefined);
    // The next edit by a person adopts it…
    assert.equal((await call("POST", "/workflows/orphan", { version: "v2", yaml }, { "x-test-actor": "alice-1" })).status, 201);
    assert.equal((await strut.workspace.getWorkflowMetadata("orphan"))!.owner, "alice-1");
    // …and a later editor does not take it over.
    await call("POST", "/workflows/orphan", { version: "v3", yaml }, { "x-test-actor": "bob-2" });
    assert.equal((await strut.workspace.getWorkflowMetadata("orphan"))!.owner, "alice-1");
    // Created by a person: theirs from the start; the listing shows it.
    await call("POST", "/workflows", { name: "mine", yaml }, { "x-test-actor": "carol-3" });
    assert.equal((await call("GET", "/workflows")).json.find((w: any) => w.name === "mine").owner, "carol-3");

    // Transfer: explicit, and an admin action.
    process.env["STRUT_API_KEY"] = "deploy-key";
    assert.equal((await call("PUT", "/workflows/orphan/owner", { owner: "bob-2" })).status, 401);
    assert.equal((await call("PUT", "/workflows/orphan/owner", { owner: "bob-2" }, { authorization: "Bearer deploy-key" })).status, 200);
    assert.equal((await strut.workspace.getWorkflowMetadata("orphan"))!.owner, "bob-2");
    assert.equal((await call("PUT", "/workflows/orphan/owner", { owner: null }, { authorization: "Bearer deploy-key" })).status, 200);
    assert.equal((await strut.workspace.getWorkflowMetadata("orphan"))!.owner, undefined);
    assert.equal((await call("PUT", "/workflows/nope/owner", { owner: "x" }, { authorization: "Bearer deploy-key" })).status, 404);
  });

  it("PUT /run-cap stores a positive cap, clears with null, rejects the rest, publishes no version", async () => {
    const { strut, call } = await boot();
    const before = (await strut.workspace.getWorkflowMetadata("wf"))!;
    assert.equal((await call("PUT", "/workflows/wf/run-cap", { maxRunCostUsd: 2.5 })).status, 200);
    const after = (await strut.workspace.getWorkflowMetadata("wf"))!;
    assert.equal(after.maxRunCostUsd, 2.5);
    assert.deepEqual(Object.keys(after.versions), Object.keys(before.versions));
    assert.equal((await call("GET", "/workflows")).json.find((w: any) => w.name === "wf").maxRunCostUsd, 2.5);
    for (const bad of [0, -1, "5", true, { usd: 5 }]) {
      assert.equal((await call("PUT", "/workflows/wf/run-cap", { maxRunCostUsd: bad })).status, 400, String(bad));
    }
    assert.equal((await call("PUT", "/workflows/wf/run-cap", { maxRunCostUsd: null })).status, 200);
    assert.equal((await strut.workspace.getWorkflowMetadata("wf"))!.maxRunCostUsd, undefined);
    assert.equal((await call("PUT", "/workflows/nope/run-cap", { maxRunCostUsd: 1 })).status, 404);
  });

  it("PUT /disabled toggles a workflow; a disabled one refuses runs (409), strut.run and subflows", async () => {
    const { strut, call, finished } = await boot();
    // A run from before, to resume once the workflow is disabled.
    const before = await call("POST", "/workflows/wf/run", { input: {} });
    assert.equal((await finished("wf", before.json.runId)).status, "success");
    const draft = { name: "Nightly", trigger: { every: "day", at: ["09:00"], tz: "UTC" } };
    const auto = await call("POST", "/workflows/wf/automations", draft);
    assert.equal(auto.status, 201, JSON.stringify(auto.json));
    assert.equal((await call("PUT", "/workflows/wf/disabled", { disabled: "yes" })).status, 400);
    assert.equal((await call("PUT", "/workflows/nope/disabled", { disabled: true })).status, 404);
    assert.equal((await call("PUT", "/workflows/wf/disabled", { disabled: true })).status, 200);
    assert.equal((await call("GET", "/workflows")).json.find((w: any) => w.name === "wf").disabled, true);
    const r = await call("POST", "/workflows/wf/run", { input: {} });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /workflow 'wf' is disabled/);
    assert.equal((await call("POST", "/workflows/wf/v1/run", { input: {} })).status, 409);
    await assert.rejects(() => strut.run("wf", {}), /workflow 'wf' is disabled/);
    await strut.workspace.publishWorkflow("parent", "v1", { steps: [{ id: "c", type: "subflow", config: { workflow: "wf" } }] });
    const sub = await strut.run("parent", {});
    assert.equal(sub.status, "error");
    assert.match(JSON.stringify(sub), /workflow 'wf' is disabled/);
    // The agents' door (meta/run-workflow) and a durable resume refuse it too.
    const authoring = (strut.services as { authoring: { runWorkflow: (name: string, input: unknown) => Promise<{ error?: string }> } }).authoring;
    assert.match((await authoring.runWorkflow("wf", {})).error ?? "", /workflow 'wf' is disabled/);
    const resumed = await call("POST", `/workflows/wf/runs/${before.json.runId}/resume`, { from: "wf/who" });
    assert.equal(resumed.status, 409);
    assert.match(resumed.json.error, /workflow 'wf' is disabled/);
    // Its schedules are held: Run now is a 409 and nothing is recorded as a failure.
    const fired = await call("POST", `/workflows/wf/automations/${auto.json.automation.id}/fire`);
    assert.equal(fired.status, 409);
    assert.match(fired.json.error, /workflow 'wf' is disabled/);
    const listed = (await call("GET", "/automations?workflow=wf")).json;
    assert.equal(JSON.stringify(listed).includes("lastFireError"), false, JSON.stringify(listed));
    assert.equal((await call("PUT", "/workflows/wf/disabled", { disabled: false })).status, 200);
    assert.equal((await call("POST", "/workflows/wf/run", { input: {} })).status, 202);
  });

  it("the builder publishes over a person's workflow with no handover: PUT /workflows/:name/publisher is gone", async () => {
    const { strut, call } = await boot();
    const authoring = (strut.services as { authoring: { publishWorkflow: (name: string, yaml: string) => Promise<{ ok?: boolean; error?: string; version?: string }> } }).authoring;
    const r = await authoring.publishWorkflow("wf", "steps:\n  - id: who2\n    type: whoami\n");
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.version, "v2");
    assert.equal((await call("GET", "/workflows")).json.find((w: any) => w.name === "wf").publisher, "ai");
    for (const publisher of ["ai", null]) {
      assert.equal((await call("PUT", "/workflows/wf/publisher", { publisher })).status, 404, String(publisher));
    }
  });

  it("a durable resume bills the principal recorded at launch, not today's owner", async () => {
    const { strut, store, call, finished } = await boot();
    await strut.workspace.setWorkflowOwner("wf", "new-owner-5");
    // A run that died mid-flight, launched back when alice was billed for it.
    const runId = "1690000000000";
    await store.append("wf", runId, { ts: new Date().toISOString(), runId, path: "wf", type: "run.start", input: {}, actor: "alice-1", principal: "alice-1" });
    const res = await call("POST", `/workflows/wf/runs/${runId}/resume`, {});
    assert.equal(res.status, 202, JSON.stringify(res.json));
    const summary = await finished("wf", runId);
    assert.equal(summary.status, "success");
    assert.deepEqual(summary.output, { actor: "alice-1", principal: "alice-1" });
    assert.equal(summary.principal, "alice-1");
  });

  it("scheduling adopts an ownerless workflow; with the Mothership required, an unowned schedule is refused at the door and at fire time", async () => {
    const { strut, call } = await boot({ resolveActor: (c) => c.req.header("x-test-actor") || undefined });
    const draft = { name: "Nightly", trigger: { every: "day", at: ["09:00"], tz: "UTC" } };
    // Whoever schedules an ownerless workflow becomes its owner…
    const made = await call("POST", "/workflows/wf/automations", draft, { "x-test-actor": "alice-1" });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.equal((await strut.workspace.getWorkflowMetadata("wf"))!.owner, "alice-1");
    // …and a later scheduler does not take it over.
    await call("PATCH", `/workflows/wf/automations/${made.json.automation.id}`, { name: "Renamed" }, { "x-test-actor": "bob-2" });
    assert.equal((await strut.workspace.getWorkflowMetadata("wf"))!.owner, "alice-1");

    await strut.workspace.publishWorkflow("orphan", "v1", { steps: STEPS });
    process.env["STRUT_MOTHERSHIP_REQUIRED"] = "1";
    try {
      // Nobody present, nobody to bill: refused, and the workflow stays as it was.
      const refused = await call("POST", "/workflows/orphan/automations", draft);
      assert.equal(refused.status, 400);
      assert.match(refused.json.error, /no owner/);
      assert.equal((await strut.workspace.getWorkflowMetadata("orphan"))!.automations, undefined);
      // A paused one is fine to store; enabling it is not.
      const paused = await call("POST", "/workflows/orphan/automations", { ...draft, enabled: false });
      assert.equal(paused.status, 201);
      const id = paused.json.automation.id as string;
      assert.match((await call("PATCH", `/workflows/orphan/automations/${id}`, { enabled: true })).json.error, /no owner/);
      // Fire launches nothing and says why where the flyout shows it.
      const fired = await call("POST", `/workflows/orphan/automations/${id}/fire`);
      assert.equal(fired.status, 400);
      assert.match(fired.json.error, /no owner/);
      assert.match((await call("GET", "/automations?workflow=orphan")).json.automations[0].lastFireError, /no owner/);
      // A person scheduling it adopts it, and then it runs — billed to them.
      assert.equal((await call("PATCH", `/workflows/orphan/automations/${id}`, { enabled: true }, { "x-test-actor": "carol-3" })).status, 200);
      const ok = await call("POST", `/workflows/orphan/automations/${id}/fire`);
      assert.equal(ok.status, 202, JSON.stringify(ok.json));
    } finally {
      delete process.env["STRUT_MOTHERSHIP_REQUIRED"];
    }
  });

  it("POST /actor/claim: claims every ownerless workflow (or the named ones) for the actor, never one someone else owns", async () => {
    const { strut, call } = await boot({ resolveActor: (c) => c.req.header("x-test-actor") || undefined });
    for (const name of ["a", "b", "c"]) await strut.workspace.publishWorkflow(name, "v1", { steps: STEPS });
    await strut.workspace.setWorkflowOwner("c", "bob-2");
    assert.equal((await call("POST", "/actor/claim", {})).status, 400, "no actor → nothing to claim for");
    assert.equal((await call("POST", "/actor/claim", { workflows: "a" }, { "x-test-actor": "alice-1" })).status, 400);

    const one = await call("POST", "/actor/claim", { workflows: ["a", "nope"] }, { "x-test-actor": "alice-1" });
    assert.equal(one.status, 200);
    assert.deepEqual(one.json.claimed, ["a"]);
    assert.deepEqual(one.json.skipped.map((s: any) => [s.workflow, s.reason]), [["nope", "not found"]]);

    const all = await call("POST", "/actor/claim", {}, { "x-test-actor": "alice-1" });
    assert.equal(all.json.actor, "alice-1");
    assert.deepEqual(all.json.claimed.sort(), ["b", "wf"]);
    assert.deepEqual(
      all.json.skipped.map((s: any) => [s.workflow, s.owner]).sort(),
      [["a", "alice-1"], ["c", "bob-2"]],
    );
    const owners = Object.fromEntries((await call("GET", "/workflows")).json.map((w: any) => [w.name, w.owner]));
    assert.deepEqual(owners, { a: "alice-1", b: "alice-1", c: "bob-2", wf: "alice-1" });
  });
});

// ── Run callbacks (`POST …/run { callback }`, src/callback.ts) ─────────────

describe("run callbacks", () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = join(tmpdir(), `strut-run-callback-${randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
  });
  afterEach(async () => {
    await closeStruts();
    await rm(tempDir, { recursive: true, force: true });
  });

  const echo = defineStep({
    type: "echo",
    input: z.object({ value: z.any() }),
    output: z.any(),
    async run(cfg) {
      return cfg.value;
    },
  });
  const boom = defineStep({
    type: "boom",
    input: z.object({}),
    output: z.any(),
    async run() {
      throw new Error("kaboom");
    },
  });

  const talker = defineStep({
    type: "talker",
    input: z.object({ said: z.string() }),
    output: z.any(),
    async run(cfg) {
      return withMessages({ ok: true }, [{ role: "user", content: cfg.said }]);
    },
  });

  /** A stand-in host: collects what strut posts. */
  async function callbackHost(): Promise<{ url: string; posts: any[]; close: () => void }> {
    const posts: any[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        posts.push({ path: req.url, body: JSON.parse(body) });
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    return { url: `http://127.0.0.1:${port}/hook?token=s3cret`, posts, close: () => server.close() };
  }

  async function until(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(cond(), "condition never held");
  }

  const boot = async () => {
    const store = new MemoryRunStore();
    const strut = await createStrut({
      workspace: new WorkspaceManager(tempDir),
      registry: await createRegistry([echo, boom, talker]),
      store,
      serveUi: false,
      enableChat: false,
      scheduler: false,
    });
    await strut.workspace.publishWorkflow("ok", "v1", {
      steps: [{ id: "e", type: "echo", config: { value: { hi: "there" } } }],
    });
    await strut.workspace.publishWorkflow("bad", "v1", { steps: [{ id: "b", type: "boom", config: {} }] });
    const run = async (path: string, body: unknown) => {
      const res = await strut.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as any };
    };
    await strut.workspace.publishWorkflow("chatty", "v1", {
      steps: [
        {
          id: "each",
          type: "foreach",
          config: { items: ["one", "two"], body: { id: "say", type: "talker", config: { said: "{{ $current }}" } } },
        },
      ],
    });
    return { store, run, app: strut.app };
  };

  it("POST …/run { callback } posts the result to the host, recording only the URL's origin", async () => {
    const host = await callbackHost();
    try {
      const { store, run } = await boot();
      const res = await run("/workflows/ok/run", { input: {}, callback: { url: host.url } });
      assert.equal(res.status, 202);
      assert.equal(res.json.callback, true, "the host's proof this server honors callbacks");
      const runId = res.json.runId as string;
      await until(() => host.posts.length === 1);
      const { path, body } = host.posts[0]!;
      assert.equal(path, "/hook?token=s3cret");
      assert.equal(typeof body.durationMs, "number");
      delete body.durationMs;
      assert.deepEqual(body, { event: "run.end", workflow: "ok", runId, status: "success", output: { hi: "there" } });

      // The URL is the host's credential: the record carries its origin, never the URL.
      const events = await store.getRunEvents("ok", runId);
      assert.deepEqual(events.find((e) => e.type === "run.start")!.callback, { origin: new URL(host.url).origin });
      assert.ok(!JSON.stringify(events).includes("s3cret"));
      assert.ok(!JSON.stringify(await store.getRunSummary("ok", runId)).includes("s3cret"));

      // The versioned twin honors it too.
      const pinned = await run("/workflows/ok/v1/run", { input: {}, callback: { url: host.url } });
      assert.equal(pinned.json.callback, true);
      await until(() => host.posts.length === 2);
      assert.equal(host.posts[1]!.body.runId, pinned.json.runId);
    } finally {
      host.close();
    }
  });

  it("links each agent transcript instead of inlining it; the link serves the bare messages", async () => {
    const host = await callbackHost();
    try {
      const { run, app, store } = await boot();
      const { json } = await run("/workflows/chatty/run", { input: {}, callback: { url: host.url } });
      await until(() => host.posts.length === 1);
      const { body } = host.posts[0]!;
      assert.equal(body.status, "success", JSON.stringify(body));
      const paths = (await store.getRunEvents("chatty", json.runId))
        .filter((e) => e.type === "step.end" && e.messages)
        .map((e) => e.path);
      assert.equal(paths.length, 2);
      assert.deepEqual(body.transcripts.map((t: any) => t.step), paths);
      assert.ok(!JSON.stringify(body).includes('"role"'), "no transcript content in the callback");
      for (const [i, t] of body.transcripts.entries()) {
        assert.equal(t.stepType, "talker");
        const res = await app.request(t.url);
        assert.equal(res.status, 200, t.url);
        assert.deepEqual(await res.json(), [{ role: "user", content: ["one", "two"][i] }]);
      }
      assert.equal((await app.request(`/workflows/chatty/runs/${json.runId}/transcripts/nope`)).status, 404);

      // The run read endpoints link the same sessions instead of inlining them.
      const served = (await (await app.request(`/workflows/chatty/runs/${json.runId}/events`)).json()) as any[];
      assert.ok(!served.some((e) => "messages" in e));
      assert.deepEqual(
        served.filter((e) => e.transcript).map((e) => e.transcript),
        body.transcripts.map((t: any) => t.url),
      );
      const sse = await (await app.request(`/workflows/chatty/runs/${json.runId}/stream`)).text();
      assert.ok(!sse.includes('"messages"') && sse.includes('"transcript"'));
    } finally {
      host.close();
    }
  });

  it("a durable resume posts run.end again: the URL is kept by the store, never by the log", async () => {
    const host = await callbackHost();
    try {
      const { store, run } = await boot();
      const res = await run("/workflows/ok/run", { input: {}, callback: { url: host.url } });
      const runId = res.json.runId as string;
      await until(() => host.posts.length === 1);
      assert.equal(await store.getRunCallback("ok", runId), host.url);
      // "Re-run from here" is a durable resume: same runId, the callback read back.
      const again = await run(`/workflows/ok/runs/${runId}/resume`, { from: "ok/e" });
      assert.equal(again.status, 202);
      await until(() => host.posts.length === 2);
      assert.deepEqual(
        host.posts.map((p) => [p.path, p.body.runId, p.body.status]),
        [["/hook?token=s3cret", runId, "success"], ["/hook?token=s3cret", runId, "success"]],
      );
      const events = await store.getRunEvents("ok", runId);
      assert.deepEqual(events.find((e) => e.type === "run.resumed")!.callback, { origin: new URL(host.url).origin });
      assert.ok(!JSON.stringify(events).includes("s3cret"));
      assert.ok(!JSON.stringify(await store.getRunSummary("ok", runId)).includes("s3cret"));
    } finally {
      host.close();
    }
  });

  it("a failed run posts status: error with the message", async () => {
    const host = await callbackHost();
    try {
      const { run } = await boot();
      const { json } = await run("/workflows/bad/run", { input: {}, callback: { url: host.url } });
      await until(() => host.posts.length === 1);
      const { body } = host.posts[0]!;
      assert.equal(body.event, "run.end");
      assert.equal(body.runId, json.runId);
      assert.equal(body.status, "error");
      assert.match(body.error.message, /kaboom/);
      assert.equal(body.output, undefined);
    } finally {
      host.close();
    }
  });

  it("a bad callback is a 400 and launches nothing; null means none", async () => {
    const { store, run } = await boot();
    for (const callback of [{}, { url: "nope" }, { url: "ftp://host/x" }, "https://host/x"]) {
      assert.equal((await run("/workflows/ok/run", { input: {}, callback })).status, 400, JSON.stringify(callback));
    }
    assert.deepEqual(await store.listRuns("ok"), []);
    const res = await run("/workflows/ok/run", { input: {}, callback: null });
    assert.equal(res.status, 202);
    assert.equal(res.json.callback, undefined);
    for (let i = 0; i < 200 && !(await store.getRunSummary("ok", res.json.runId)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  });
});

// ── The MCP door ───────────────────────────────────────────────────────────
//
// `POST /mcp/builder` (src/ai/mcp.ts) over a real listener with the SDK's
// HTTP client: the gate in front of both doors, and what the builder door
// adds for a caller that is not the UI — absolute artifact links carrying
// the file token, `ui` deep links, the actor stamped. The protocol itself is
// src/ai/mcp.test.ts; the assistant door (`POST /mcp`) is
// src/mcp-assistant.test.ts.

describe("the MCP doors (POST /mcp, POST /mcp/builder)", () => {
  const KEY = "mcp-key";
  let tempDir: string;
  let savedKey: string | undefined;
  let savedPeerKey: string | undefined;
  beforeEach(async () => {
    savedKey = process.env["STRUT_API_KEY"];
    savedPeerKey = process.env["STRUT_PEER_KEY"];
    process.env["STRUT_API_KEY"] = KEY;
    delete process.env["STRUT_PEER_KEY"];
    tempDir = join(tmpdir(), `strut-mcp-door-${randomUUID()}`);
    await mkdir(tempDir, { recursive: true });
  });
  afterEach(async () => {
    await closeStruts();
    if (savedKey === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = savedKey;
    if (savedPeerKey === undefined) delete process.env["STRUT_PEER_KEY"];
    else process.env["STRUT_PEER_KEY"] = savedPeerKey;
    await rm(tempDir, { recursive: true, force: true });
  });

  /** Writes a file into the run's artifact directory — what a workflow's
   *  `artifacts: [{ path }]` points at. */
  const writer = defineStep({
    type: "writer",
    input: z.object({ name: z.string(), text: z.string() }),
    output: z.any(),
    async run(cfg, ctx: StepContext<StrutCapabilities>) {
      await ctx.services.artifacts.write(ctx.runId, cfg.name, cfg.text);
      return { wrote: cfg.name };
    },
  });
  const YAML = `name: deliver
steps:
  - id: w
    type: writer
    config: { name: plan.md, text: "# plan" }
  - id: result
    type: pack
    config:
      text: wrote the plan
      artifacts: [{ id: plan, title: Plan, path: plan.md }]
`;
  const boot = async (extra: Record<string, unknown> = {}) =>
    createStrut({
      workspace: new WorkspaceManager(join(tempDir, `ws-${randomUUID()}`)),
      registry: await createRegistry([writer]),
      store: new MemoryRunStore(),
      serveUi: false,
      scheduler: false,
      ...extra,
    });
  const json = (r: { content: unknown }) => JSON.parse((r.content as Array<{ text: string }>)[0]!.text);
  const rpc = (strut: Awaited<ReturnType<typeof boot>>, headers: Record<string, string>, path = "/mcp") =>
    strut.app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

  it("both doors are behind the gate: 401 without the key, 403 for a peer, 405 for GET and DELETE; /mcp is the assistant set, /mcp/builder the builder's; off with enableMcp: false", async () => {
    process.env["STRUT_PEER_KEY"] = "peer-key";
    const strut = await boot();
    for (const path of ["/mcp", "/mcp/builder"]) {
      assert.equal((await rpc(strut, {}, path)).status, 401, path);
      assert.equal((await rpc(strut, { authorization: "Bearer peer-key" }, path)).status, 403, path);
      const ok = await rpc(strut, { authorization: `Bearer ${KEY}` }, path);
      assert.equal(ok.status, 200, path);
      assert.equal(ok.headers.get("content-type"), "text/event-stream");
      const listed = await ok.text();
      assert.equal(listed.includes('"name":"create_workflow"'), path === "/mcp/builder", path);
      assert.equal(listed.includes('"name":"ask_workflow_builder"'), path === "/mcp", path);
      for (const method of ["GET", "DELETE"]) {
        assert.equal((await strut.app.request(path, { method, headers: { authorization: `Bearer ${KEY}` } })).status, 405, `${method} ${path}`);
      }
    }
    const off = await boot({ enableMcp: false });
    assert.equal((await rpc(off, { authorization: `Bearer ${KEY}` })).status, 404);
    assert.equal((await rpc(off, { authorization: `Bearer ${KEY}` }, "/mcp/builder")).status, 404);
  });

  it("serves the builder's tools over HTTP: artifact links absolute with the file token, ui deep links, the actor stamped", async () => {
    const strut = await boot();
    const port = await strut.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const clientFor = async (headers: Record<string, string>) => {
      const client = new Client({ name: "test", version: "0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/mcp/builder`), { requestInit: { headers: { authorization: `Bearer ${KEY}`, ...headers } } }),
      );
      return client;
    };
    const client = await clientFor({ "x-strut-actor": "evan" });
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.map((t) => t.name).includes("create_workflow"));
      assert.ok(client.getInstructions()!.includes(`${base}/`), "the UI's URL is the request's origin");

      const created = json(await client.callTool({ name: "create_workflow", arguments: { name: "deliver", yaml: YAML } }));
      assert.equal(created.ok, true, JSON.stringify(created));
      assert.equal(created.ui, `${base}/?wf=deliver`);

      const run = json(await client.callTool({ name: "run_workflow", arguments: { name: "deliver", input: {} } }));
      assert.equal(run.status, "success", JSON.stringify(run));
      const token = fileToken({ kind: "run", id: run.runId })!;
      assert.deepEqual(run.artifacts, [{ id: "plan", kind: "markdown", title: "Plan", url: `${base}/artifacts/${run.runId}/plan.md?t=${token}` }]);
      assert.equal(run.ui, `${base}/?wf=deliver&run=${run.runId}`);
      // The link opens the file by its token alone; without it the file is behind the key.
      const file = await fetch(run.artifacts[0].url);
      assert.equal(file.status, 200);
      assert.equal(await file.text(), "# plan");
      assert.equal((await fetch(`${base}/artifacts/${run.runId}/plan.md`)).status, 401);

      // get_run carries the same links; the run is the actor's.
      const read = json(await client.callTool({ name: "get_run", arguments: { name: "deliver", runId: run.runId, wait: 1000 } }));
      assert.deepEqual(read.summary.artifacts, run.artifacts);
      assert.equal(read.summary.actor, "evan");
      assert.equal(read.ui, run.ui);

      // Behind a proxy the links are what the proxy says.
      const proxied = await clientFor({ "x-forwarded-proto": "https", "x-forwarded-host": "strut.example" });
      const viaProxy = json(await proxied.callTool({ name: "get_run", arguments: { name: "deliver", runId: run.runId } }));
      assert.equal(viaProxy.ui, `https://strut.example/?wf=deliver&run=${run.runId}`);
      assert.ok(viaProxy.summary.artifacts[0].url.startsWith(`https://strut.example/artifacts/${run.runId}/plan.md?t=`), viaProxy.summary.artifacts[0].url);
      await proxied.close();
    } finally {
      await client.close();
      await strut.close();
    }
  });

  it("publicUrl names the base for every link; without the chat /mcp serves the builder set; the host's section is in the prompt", async () => {
    let notes = "Deployment notes: everything built here is a newsletter.";
    const strut = await boot({
      enableChat: false,
      enableMcp: true,
      publicUrl: "https://public.example/",
      chatSystem: ({ chatId, actor }) => `${notes} (chat ${chatId}, actor ${actor ?? "none"})`,
    });
    const port = await strut.listen(0, "127.0.0.1");
    const client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${KEY}`, "x-strut-actor": "evan" } },
      }),
    );
    try {
      assert.ok(client.getInstructions()!.includes("https://public.example/"));
      assert.ok(client.getInstructions()!.includes("deployment's own notes"), "instructions say the prompt holds them");
      // The chat's host section, between strut's rules and the step catalog
      // — read at each prompts/get, so an edit shows at once.
      const text = () => client.getPrompt({ name: "workflow-builder" }).then((p) => (p.messages[0]!.content as { text: string }).text);
      const first = await text();
      assert.ok(first.includes("Deployment notes: everything built here is a newsletter. (chat mcp, actor evan)"), first.slice(-400));
      assert.ok(first.indexOf("Deployment notes") < first.indexOf("Available steps:"), "before the catalog");
      notes = "Deployment notes: now podcasts.";
      assert.ok((await text()).includes("now podcasts"));
      await client.callTool({ name: "create_workflow", arguments: { name: "deliver", yaml: YAML } });
      const run = json(await client.callTool({ name: "run_workflow", arguments: { name: "deliver", input: {} } }));
      assert.equal(run.ui, `https://public.example/?wf=deliver&run=${run.runId}`);
      assert.ok(run.artifacts[0].url.startsWith(`https://public.example/artifacts/${run.runId}/plan.md?t=`), run.artifacts[0].url);
    } finally {
      await client.close();
      await strut.close();
    }
  });
});

describe("GET /workflows/:name/versions", () => {
  it("counts the newest RUN_LIST_SCAN_MAX runs, no further, and says so", async () => {
    const dir = join(tmpdir(), `strut-versions-test-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    try {
      const ws = new WorkspaceManager(dir);
      await ws.publishWorkflow("busy", "v1", { steps: [{ id: "a", type: "log", config: { message: "one" } }] });
      await ws.publishWorkflow("busy", "v2", { steps: [{ id: "a", type: "log", config: { message: "two" } }] });
      const [h1, h2] = [await ws.getWorkflowHash("busy", "v1"), await ws.getWorkflowHash("busy", "v2")];
      const store = new MemoryRunStore();
      const at = Date.now();
      // 200 old runs of v1, then 1,000 of v2.
      for (let i = 0; i < 1_200; i++) {
        const runId = String(at + i);
        await store.finalize("busy", runId, { runId, workflow: "busy", startedAt: new Date(at + i).toISOString(), finishedAt: "", durationMs: 0, status: "success", input: {}, workflowHash: (i < 200 ? h1 : h2)! } as RunSummary);
      }
      let reads = 0;
      const getRunSummary = store.getRunSummary.bind(store);
      store.getRunSummary = (w, r) => (reads++, getRunSummary(w, r));
      const strut = await createStrut({ workspace: ws, store, serveUi: false, enableChat: false, stt: false, systemWorkflows: false, browserWorkflows: false, journeyWorkflows: false, privacyWorkflows: false, mediaWorkflows: false });
      reads = 0;
      const body = (await (await strut.app.request("/workflows/busy/versions")).json()) as { versions: Array<{ version: string; runs: number }>; scanned: number; more?: boolean };
      assert.equal(reads, 1_000, "the newest 1,000 summaries, not all 1,200");
      assert.deepEqual(body.versions.map((v) => [v.version, v.runs]), [["v2", 1_000], ["v1", 0]]);
      assert.deepEqual([body.scanned, body.more], [1_000, true]);
    } finally {
      await closeStruts();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
