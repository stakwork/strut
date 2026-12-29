import { after, before, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { createStrut, type Strut } from "../createStrut.js";
import { createRegistry } from "../steps/registry.js";
import { defineStep, withMessages, type StepContext, type StepRegistry } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import { FileWorkspaceStore } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { appIdentity, appOfIdentity, appUserTag, fileToken, personToken } from "../auth.js";
import { kitForTests } from "../test-util/app-kit.js";
import { testBackends } from "../graph/test-util.js";
import type { GraphBackend } from "../graph/backend.js";
import { GraphWorkspaceStore } from "../graph/workspace-store.js";
import { createUsagePass } from "../usage.js";
import type { KitLocation } from "./kit.js";
import { buildTools } from "../ai/tools.js";
import { APP_TOOL_META, STEP_RUN_TOOL, appJobId, buildAppTools, grantRefusal, keptFromApp, knowledgeAdminPage, scopeAppJobs, usesApp } from "./tools.js";
import { JOB_FILE_PART_BYTES, jobRoot, saveJobUpload } from "../jobs.js";
import { UPLOAD_PART_BYTES } from "../ai/attachments.js";
import { runSingleStep, runStep } from "../run-step.js";
import { manifestSchema, parseManifest } from "./manifest.js";
import type { AppCall, AppUsage } from "./monitor.js";

/**
 * The app door (plans/apps.md §5, §7.2, §9): `step_run` under an app's
 * grants — refused outside them, on a run/* call to an ungranted workflow,
 * on a graph write to an undeclared type, or to one strut keeps for itself
 * (an edit by ref_id of a Concept among them), on llm whatever the manifest says, on a params widening, on
 * a missing or foreign token; `run/launch { key }` returning the in-flight
 * run; a run launched through it seeing `ctx.app`; writes kept under
 * `step:<type>` with the actor and the app on their summary, reads not,
 * `app/report-error` kept and read back by `app/get`; a page's jobs in the
 * app's namespace — its uploads, the runs it launches under them, a
 * non-holding read beside another, files on a launch; the tool listed
 * app-only on both MCP doors. Then the builder's own app tools and editor.
 */

const KEY = "apps-door-key";
const auth = { authorization: `Bearer ${KEY}`, "x-strut-actor": "viewer" };

const score = defineStep({
  type: "score",
  input: z.object({ value: z.number() }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    await ctx.services.artifacts?.write(ctx.runId, "report.txt", `score ${cfg.value * 2}`);
    return { score: cfg.value * 2 };
  },
});
const nap = defineStep({
  type: "nap",
  input: z.object({ ms: z.number() }),
  output: z.any(),
  async run(cfg) {
    await new Promise((r) => setTimeout(r, cfg.ms));
    return { slept: cfg.ms };
  },
});
const whoami = defineStep({
  type: "whoami",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx) {
    return { app: ctx.app ?? null, actor: ctx.actor ?? null, principal: ctx.principal ?? null };
  },
});
/** An agent stand-in: its session rides on its output, as the agent step's does. */
const talker = defineStep({
  type: "talker",
  input: z.object({ task: z.string() }),
  output: z.any(),
  async run(cfg) {
    return withMessages({ result: "said" }, [
      { role: "system", content: "you talk" },
      { role: "user", content: cfg.task },
      { role: "assistant", content: [{ type: "text", text: "said it" }] },
    ]);
  },
});
/** Reads one file of a folder a step handed it — a job's uploads/. */
const cat = defineStep({
  type: "cat",
  input: z.object({ dir: z.string(), file: z.string(), ms: z.number().default(0) }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.ms) await new Promise((r) => setTimeout(r, cfg.ms));
    return { text: await readFile(join(cfg.dir, cfg.file), "utf8"), job: ctx.job ?? null };
  },
});
const attached = defineStep({
  type: "attached",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx) {
    return { attachments: ctx.attachments ?? [] };
  },
});
/** Opens the session a run names and says where it opened (an agent with `session:`). */
const sess = defineStep({
  type: "sess",
  input: z.object({ id: z.string() }),
  output: z.any(),
  async run(cfg, ctx) {
    const open = await (ctx.services as { sessions: { open: (id: string, h: { runId: string; path: string }) => Promise<{ id: string; release(): void }> } }).sessions.open(cfg.id, { runId: ctx.runId, path: ctx.path });
    open.release();
    return { opened: open.id };
  },
});
const big = defineStep({
  type: "big",
  input: z.object({}),
  output: z.any(),
  async run() {
    return { blob: "x".repeat(6 * 1024 * 1024) };
  },
});

const WORKFLOWS: Record<string, string> = {
  "score-wf": `name: score-wf\ninput:\n  value: { type: number }\nsteps:\n  - id: s\n    type: score\n    config: { value: "{{ input.value }}" }\n  - id: out\n    type: pack\n    config:\n      score: "{{ s.score }}"\n      artifacts: [{ id: report, title: Report, path: report.txt }]\n`,
  // Two steps: a cancel is cooperative and lands at the boundary between them.
  "slow-wf": `name: slow-wf\nsteps:\n  - id: n1\n    type: nap\n    config: { ms: 700 }\n  - id: n2\n    type: nap\n    config: { ms: 700 }\n`,
  "echo-app": `name: echo-app\nsteps:\n  - id: w\n    type: whoami\n`,
  "talk-wf": `name: talk-wf\nsteps:\n  - id: a\n    type: talker\n    config: { task: "say it" }\n`,
  agentish: `name: agentish\nparams:\n  tools: []\nsteps:\n  - id: a\n    type: agent\n    config:\n      prompt: hi\n      agentTools: "{{ params.tools }}"\n`,
  "grader-run": `name: grader-run\nsealed: true\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\n`,
  // A sealed workflow a person grants an app: the assistant's stand-in, opening its session.
  assistant: `name: assistant\nsealed: true\ninput:\n  session: { type: string }\n  ms: { type: number, required: false }\nsteps:\n  - id: s\n    type: sess\n    config: { id: "{{ input.session }}" }\n  - id: n\n    type: nap\n    config: { ms: "{{ input.ms || 0 }}" }\n  - id: out\n    type: pack\n    config: { opened: "{{ s.opened }}" }\n`,
  // A job's uploads read by a run that holds the job's folder, and by one that does not.
  "read-upload": `name: read-upload\ninput:\n  file: { type: string }\nsteps:\n  - id: dir\n    type: job/dir\n    config: { hold: false }\n  - id: c\n    type: cat\n    config: { dir: "{{ dir.path }}", file: "{{ input.file }}", ms: 400 }\n`,
  "hold-upload": `name: hold-upload\ninput:\n  file: { type: string }\nsteps:\n  - id: dir\n    type: job/dir\n  - id: c\n    type: cat\n    config: { dir: "{{ dir.path }}", file: "{{ input.file }}", ms: 400 }\n`,
  "attach-wf": `name: attach-wf\nsteps:\n  - id: a\n    type: attached\n`,
};

const MANIFESTS: Record<string, string> = {
  bench: [
    "title: Bench",
    "grants:",
    "  workflows: [score-wf, slow-wf, echo-app, agentish, grader-run, talk-wf, read-upload, hold-upload, attach-wf, assistant]",
    "  steps: [graph/*, app/get, whoami, big, run/launch, job/upload, job/delete-upload, job/get, job/list, job/read, job/file]",
    "",
  ].join("\n"),
  strict: "title: Strict\ngrants:\n  workflows: [score-wf]\n",
  nodes: "title: Nodes\ngrants:\n  steps: [graph/*]\n",
  autos: "title: Autos\ngrants:\n  automations: [score-wf]\n",
  paid: "title: Paid\ngrants:\n  steps: [llm, exec, agent, acp/prompt, meta/*, sqlite/*, automation/*, job/start, app/publish, app/pin]\n",
};
const APP_TSX = 'export default function App() { return <p className="p-2">hi</p>; }\n';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Parse the first `data:` line of a stateless door's SSE answer. */
const sseResult = (text: string): any => {
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  return line ? JSON.parse(line.slice(6)) : undefined;
};

describe("step_run — the app door", () => {
  let kit: KitLocation;
  let root: string;
  let dataDir: string;
  let strut: Strut;
  let registry: StepRegistry;
  /** The store as built: `strut.workspace` is this one, watched. */
  let workspace: FileWorkspaceStore;
  const store = new MemoryRunStore();
  const backend = testBackends()[0]!;
  let graph: GraphBackend | undefined;
  let conceptRef: string | undefined;
  let savedKey: string | undefined;
  let tools: ReturnType<typeof buildAppTools>;
  let identity: string;

  const call = async (args: Record<string, unknown>) =>
    (await (tools[STEP_RUN_TOOL] as any).execute(args, { toolCallId: "t", messages: [] })) as { error?: string; result?: any };
  const ok = async (args: Record<string, unknown>) => {
    const r = await call(args);
    assert.equal(r.error, undefined, r.error);
    return r.result;
  };
  const refused = async (args: Record<string, unknown>, re: RegExp) => {
    const r = await call(args);
    assert.ok(r.error, `expected a refusal, got ${String(JSON.stringify(r.result)).slice(0, 200)}`);
    assert.match(r.error, re);
  };
  const rpc = async (path: string, method: string, params: unknown) => {
    const res = await strut.app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...auth },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return sseResult(text);
  };

  /** `fn` with another strut's credential here (`STRUT_PEER_KEY`). */
  const withPeerKey = async <T,>(fn: (peer: Record<string, string>) => Promise<T>): Promise<T> => {
    const saved = process.env["STRUT_PEER_KEY"];
    process.env["STRUT_PEER_KEY"] = "apps-door-peer";
    try {
      return await fn({ authorization: "Bearer apps-door-peer" });
    } finally {
      if (saved === undefined) delete process.env["STRUT_PEER_KEY"];
      else process.env["STRUT_PEER_KEY"] = saved;
    }
  };

  before(async () => {
    savedKey = process.env["STRUT_API_KEY"];
    process.env["STRUT_API_KEY"] = KEY;
    kit = await kitForTests();
    root = await mkdtemp(join(tmpdir(), "strut-app-door-"));
    dataDir = join(root, "ws");
    if (!backend.skip) {
      graph = await backend.open();
      const written = await graph.nodes.write({ type: "Concept", data: { name: "Job", description: "the job page" } }, "create", { namespace: "default" });
      conceptRef = written.ref_id;
    }
    registry = await createRegistry([score, nap, whoami, talker, big, cat, attached, sess]);
    workspace = new FileWorkspaceStore(dataDir);
    strut = await createStrut({
      workspace,
      store,
      registry,
      kit,
      ...(graph ? { graph } : {}),
      scheduler: false,
      enableChat: true,
      serveUi: false,
      job: false,
      orchestrator: false,
      builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
    for (const [name, yaml] of Object.entries(WORKFLOWS)) await workspace.publishWorkflowByContent(name, yaml);
    for (const [name, manifest] of Object.entries(MANIFESTS)) {
      const dir = join(root, "apps", name);
      for (const [rel, text] of Object.entries({ "app.yaml": manifest, "src/App.tsx": APP_TSX })) {
        await mkdir(join(dir, dirname(rel)), { recursive: true });
        await writeFile(join(dir, rel), text, "utf8");
      }
      const r = await strut.apps.publish(dir, name, { surface: "person" });
      assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    }
    tools = buildAppTools({ apps: strut.apps, registry, services: strut.services, actor: "viewer", runStepDeps: { store, workspace } });
    identity = appIdentity("bench", "v1");
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    if (graph) await backend.close(graph);
    if (savedKey === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = savedKey;
    await rm(root, { recursive: true, force: true });
  });

  it("the identity: the scope and its token; a missing, foreign, forged or unsigned token opens nothing", async () => {
    assert.equal(identity, `app:bench@v1.${fileToken({ kind: "app", id: "bench@v1" })}`);
    assert.deepEqual(appOfIdentity(identity), { name: "bench", version: "v1" });
    assert.equal(appOfIdentity(fileToken({ kind: "run", id: "1" })), undefined, "a run's file token");
    assert.equal(appOfIdentity(`app:bench@v1.${fileToken({ kind: "app", id: "other@v1" })}`), undefined, "another app's token on this scope");
    assert.equal(appOfIdentity("app:bench@v1."), undefined, "unsigned, on a strut that signs");
    assert.equal(appOfIdentity("app:bench@v2." + fileToken({ kind: "app", id: "bench@v1" })), undefined, "another version");
    await refused({ type: "run/list", config: { workflow: "score-wf" } }, /not a valid app identity/);
    await refused({ type: "run/list", config: { workflow: "score-wf" }, app: "nope" }, /not a valid app identity/);
    await refused({ type: "run/list", config: { workflow: "score-wf" }, app: appIdentity("ghost", "v1") }, /no app ghost@v1/);
  });

  it("automation/*: an admin viewer manages the granted workflow's schedules; run-now and a workflow outside the grant stay refused", async () => {
    const autos = appIdentity("autos", "v1");
    // An admin's connection (createStrut's appDoor), on the workspace it wires.
    const admin = buildAppTools({ apps: strut.apps, registry, services: strut.services, actor: "viewer", admin: true, workspace: strut.workspace, runStepDeps: { store, workspace: strut.workspace } });
    const asAdmin = async (args: Record<string, unknown>) => (await (admin[STEP_RUN_TOOL] as any).execute(args, { toolCallId: "t", messages: [] })) as { error?: string; result?: any };
    const ok = async (args: Record<string, unknown>) => {
      const r = await asAdmin(args);
      assert.equal(r.error, undefined, r.error);
      return r.result;
    };
    const refused = async (args: Record<string, unknown>, re: RegExp) => {
      const r = await asAdmin(args);
      assert.ok(r.error);
      assert.match(r.error, re);
    };
    // The viewer is not an admin here: a member's connection changes nothing.
    const member = buildAppTools({ apps: strut.apps, registry, services: strut.services, actor: "viewer", workspace: strut.workspace, runStepDeps: { store, workspace: strut.workspace } });
    const asMember = (await (member[STEP_RUN_TOOL] as any).execute({ type: "automation/create", config: { workflow: "score-wf", name: "x", trigger: { every: "day", at: ["09:00"], tz: "UTC" } }, app: autos }, { toolCallId: "t", messages: [] })) as { error?: string };
    assert.match(asMember.error ?? "", /an admin's/);
    const daily = { every: "day", at: ["09:00"], tz: "UTC" };
    const made = (await ok({ type: "automation/create", config: { workflow: "score-wf", name: "Morning", trigger: daily }, app: autos })) as { automation: { id: string; runsAs?: string } };
    assert.equal(made.automation.runsAs, "viewer", "a fire runs as the viewer who made it: the workflow's owner");
    const id = made.automation.id;
    const paused = (await ok({ type: "automation/update", config: { workflow: "score-wf", id, enabled: false }, app: autos })) as { automation: { enabled: boolean } };
    assert.equal(paused.automation.enabled, false);
    assert.equal(((await ok({ type: "automation/list", config: {}, app: autos })) as { automations: unknown[] }).automations.length, 1);
    await refused({ type: "automation/list", config: { workflow: "slow-wf" }, app: autos }, /not in this app's grants\.automations: score-wf/);
    await refused({ type: "automation/run-now", config: { workflow: "score-wf", id }, app: autos }, /off-schedule/);
    await ok({ type: "automation/delete", config: { workflow: "score-wf", id }, app: autos });
    // No grants.automations: nothing, whatever grants.steps says.
    await refused({ type: "automation/list", config: {}, app: appIdentity("paid", "v1") }, /needs grants\.automations/);
  });

  it("refuses: a step outside grants.steps, run/* on an ungranted workflow, a sealed workflow, llm whatever the manifest says, a family not here yet, a params widening", async () => {
    const strict = appIdentity("strict", "v1");
    await refused({ type: "run/list", config: { workflow: "slow-wf" }, app: strict }, /workflow "slow-wf" is not granted .* grants\.workflows: score-wf/);
    await refused({ type: "run/list", config: {}, app: strict }, /needs `workflow`/);
    await refused({ type: "graph/graph-get", config: { ref_id: "x" }, app: strict }, /not granted .* grants\.steps: \(none\)/);
    await refused({ type: "whoami", config: {}, app: strict }, /not granted/);
    // A person's publish naming a sealed workflow is their grant of it (the
    // next test); taken back, the workflow is refused by name again.
    assert.equal(await strut.apps.revoke("bench", "grader-run"), true);
    await refused({ type: "run/list", config: { workflow: "grader-run" }, app: identity }, /sealed — a person grants it to an app .* bench holds no grant of it/);
    const paid = appIdentity("paid", "v1");
    for (const type of ["llm", "exec", "agent", "acp/prompt"]) await refused({ type, config: {}, app: paid }, /paid or shell-shaped/);
    await refused({ type: "meta/run-workflow", config: {}, app: paid }, /sealed/);
    // `sqlite/*` in grants.steps grants nothing: grants.sqlite does (plans/apps.md §4.4).
    await refused({ type: "sqlite/query", config: { sql: "select 1" }, app: paid }, /runs on the app's own database, and this app does not grant it/);
    await refused({ type: "automation/list", config: {}, app: paid }, /needs grants\.automations in app\.yaml/);
    await refused({ type: "job/start", config: {}, app: paid }, /run\/launch \{ job \}.*an agent's door/);
    await refused({ type: "app/publish", config: {}, app: paid }, /does not author apps/);
    await refused({ type: "app/pin", config: { name: "paid" }, app: paid }, /the person's call/);
    // An app may filter a granted workflow's runs by job; it reads no job
    // past its grants. (Launching under its own jobs: the job test below.)
    assert.deepEqual(await ok({ type: "run/list", config: { workflow: "score-wf", job: "j" }, app: identity }), []);
    await refused({ type: "run/list", config: { job: "j" }, app: identity }, /needs `workflow`/);
    await refused({ type: "run/files", config: { job: "j", path: "x.md" }, app: identity }, /needs `workflow`/);
    await refused({ type: "run/launch", config: { workflow: "score-wf", job: "{{ input.j }}" }, app: identity }, /must be a literal job id/);
    await refused({ type: "run/launch", config: { workflow: "agentish", params: { tools: ["app/list"] } }, app: identity }, /params may not widen/);
    await refused({ type: "nope/step", config: {}, app: identity }, /not granted/);
    // The pure check, on a manifest alone.
    const m = parseManifest("title: T\ngrants: { steps: ['graph/*'] }\n");
    assert.ok(m.ok);
    assert.equal(grantRefusal("graph/graph-search", {}, m.manifest, registry), null);
    assert.match(grantRefusal("app/get", {}, m.manifest, registry)!, /not granted/);
    assert.equal(grantRefusal("app/report-error", {}, m.manifest, registry), null, "always granted");
    assert.equal(grantRefusal("app/state", {}, m.manifest, registry), null, "always granted");
    // A worker's page grants each of its package's worker steps by name: one grants no other.
    const worker = parseManifest("title: T\nworker: acme/work\ngrants: { steps: [acme/work/next, acme/work/me] }\n");
    assert.ok(worker.ok);
    assert.equal(grantRefusal("acme/work/me", {}, worker.manifest, registry), null);
    assert.match(grantRefusal("acme/work/withdraw", {}, worker.manifest, registry)!, /step "acme\/work\/withdraw" is not granted to this app — its grants.steps: acme\/work\/next, acme\/work\/me/);
    assert.ok(!keptFromApp("app/state"), "never kept");
    assert.ok(keptFromApp("graph/edit-node") && keptFromApp("app/report-error") && !keptFromApp("run/list") && !keptFromApp("graph/graph-get"));
    // A worker's step is never kept (plans/human-steps.md §5.2), whatever it is.
    const reg = { "graph/edit-node": { worker: true } } as unknown as StepRegistry;
    assert.ok(!keptFromApp("graph/edit-node", reg), "a step marked worker is never kept");
  });

  it("a preview (app/look { path }): hosted under its label with no version recorded, served with its identity, calls checked against ITS manifest, uncounted", async () => {
    const dir = join(root, "apps", "draft-app");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "app.yaml"), "title: Draft\ngrants:\n  steps: [whoami]\n", "utf8");
    await writeFile(join(dir, "src", "App.tsx"), APP_TSX, "utf8");
    const p = await strut.apps.preview(dir, "draft-app", { surface: "ai" });
    assert.ok(p.ok, p.ok ? "" : p.errors.join("\n"));
    assert.match(p.version, /^preview-[0-9a-f]{12}$/);
    assert.equal(await strut.workspace.getApp("draft-app"), null, "no version recorded");
    assert.deepEqual(strut.apps.previewOf("draft-app", p.version)?.manifest.grants.steps, ["whoami"]);
    assert.equal(strut.apps.previewOf("bench", p.version), null, "another app's name");

    // The file route hosts it where a version would be: the token minted, the identity written in.
    const listed = (await (await strut.app.request(`/apps/draft-app/${p.version}/files`, { headers: auth })).json()) as { token: string; hash: string; files: string[] };
    assert.equal(listed.hash, p.hash);
    assert.ok(listed.files.includes("dist/index.html"));
    const html = await (await strut.app.request(`/apps/draft-app/${p.version}/files/dist/index.html?t=${encodeURIComponent(listed.token)}`)).text();
    const previewId = appIdentity("draft-app", p.version);
    assert.ok(html.includes(`content="${previewId}"`));
    assert.deepEqual(appOfIdentity(previewId), { name: "draft-app", version: p.version });
    assert.equal((await strut.app.request(`/apps/draft-app/preview-000000000000/files`, { headers: auth })).status, 404);

    assert.deepEqual(await ok({ type: "whoami", config: {}, app: previewId }), { app: { name: "draft-app", version: p.version }, actor: "viewer", principal: "viewer" });
    await refused({ type: "big", config: {}, app: previewId }, /not granted/);
    await refused({ type: "whoami", config: {}, app: appIdentity("draft-app", "preview-000000000000") }, /no longer hosted/);
    assert.equal((await strut.app.request("/apps/draft-app/usage", { headers: auth })).status, 404, "counted nowhere");
  });

  it("a page's config is data: text holding {{ }} reaches the step as it was typed; with `input`, its templates resolve", async () => {
    // Jamie's send: the person's message is the launched run's input.
    const inputOf = async (runId: string) => {
      await ok({ type: "run/get", config: { workflow: "echo-app", runId, wait: 10_000 }, app: identity });
      return (await store.getRunEvents("echo-app", runId)).find((e) => e.type === "run.start")!.input;
    };
    const prompt = 'on a schedule, every hour, with { since: "{{ last }}" }, and {{ input.x }}';
    const sent = await ok({ type: "run/launch", config: { workflow: "echo-app", input: { prompt } }, app: identity });
    assert.deepEqual(await inputOf(sent.runId), { prompt });

    const templated = await ok({ type: "run/launch", config: { workflow: "echo-app", input: { prompt: "{{ input.p }}" } }, input: { p: "hi" }, app: identity });
    assert.deepEqual(await inputOf(templated.runId), { prompt: "hi" });
  });

  it("a sealed workflow a person granted: its pages launch it, each viewer reaching only their own runs, on a thread kept per app and viewer", async () => {
    const other = buildAppTools({ apps: strut.apps, registry, services: strut.services, actor: "other", runStepDeps: { store, workspace: strut.workspace } });
    const asOther = async (args: Record<string, unknown>) =>
      (await (other[STEP_RUN_TOOL] as any).execute(args, { toolCallId: "t", messages: [] })) as { error?: string; result?: any };
    assert.ok((await strut.apps.grantsOf("bench")).some((g) => g.workflow === "assistant"), "the person's publish granted it");

    const mine = await ok({ type: "run/launch", config: { workflow: "assistant", input: { session: "assistant" } }, app: identity });
    const done = await ok({ type: "run/get", config: { workflow: "assistant", runId: mine.runId, wait: 10_000 }, app: identity });
    assert.equal(done.status, "success", JSON.stringify(done.error));
    assert.equal(done.output.opened, "app/bench/viewer/assistant", "the viewer's thread in this app, never the session the page named");
    assert.deepEqual([done.origin, done.app?.name, done.actor], ["app", "bench", "viewer"]);
    const theirs = (await asOther({ type: "run/launch", config: { workflow: "assistant", input: { session: "assistant" } }, app: identity })).result;
    const theirsDone = (await asOther({ type: "run/get", config: { workflow: "assistant", runId: theirs.runId, wait: 10_000 }, app: identity })).result;
    assert.equal(theirsDone.output.opened, "app/bench/other/assistant");

    // Each viewer lists and reads only their own; another's is not found.
    assert.deepEqual((await ok({ type: "run/list", config: { workflow: "assistant" }, app: identity })).map((r: any) => r.runId), [mine.runId]);
    assert.deepEqual((await asOther({ type: "run/list", config: { workflow: "assistant" }, app: identity })).result.map((r: any) => r.runId), [theirs.runId]);
    // A run with no summary (cut off by a restart): whose it is comes off its
    // run.start alone — never the whole log, which a page's poll would read
    // again each time — and each summary is read once.
    const cutOff = String(Number(theirs.runId) + 1);
    const at = new Date().toISOString();
    await store.append("assistant", cutOff, { ts: at, runId: cutOff, path: "assistant", type: "run.start", input: { session: "assistant" }, actor: "viewer", origin: "app", app: { name: "bench", version: "v1" } });
    await store.append("assistant", cutOff, { ts: at, runId: cutOff, path: "assistant/s", type: "step.start", stepType: "value" });
    const reads: string[] = [];
    const { getRunEvents, getRunSummary } = store;
    store.getRunEvents = async (wf, id) => (reads.push(`events ${id}`), getRunEvents.call(store, wf, id));
    store.getRunSummary = async (wf, id) => (reads.push(`summary ${id}`), getRunSummary.call(store, wf, id));
    try {
      assert.deepEqual((await ok({ type: "run/list", config: { workflow: "assistant" }, app: identity })).map((r: any) => [r.runId, r.status]), [[cutOff, "stale"], [mine.runId, "success"]]);
      assert.deepEqual((await asOther({ type: "run/list", config: { workflow: "assistant" }, app: identity })).result.map((r: any) => r.runId), [theirs.runId]);
      assert.ok(!reads.some((r) => r.startsWith("events ")), reads.join(", "));
      assert.equal(reads.filter((r) => r === `summary ${theirs.runId}`).length, 2, "once per list");
    } finally {
      store.getRunEvents = getRunEvents;
      store.getRunSummary = getRunSummary;
    }
    assert.match((await asOther({ type: "run/get", config: { workflow: "assistant", runId: mine.runId }, app: identity })).error!, /not found/);
    assert.deepEqual((await asOther({ type: "run/events", config: { workflow: "assistant", runId: mine.runId }, app: identity })).result, []);
    assert.match((await asOther({ type: "run/transcript", config: { workflow: "assistant", runId: mine.runId, path: "assistant/s" }, app: identity })).error!, /not found/);
    assert.match((await asOther({ type: "run/cancel", config: { workflow: "assistant", runId: mine.runId }, app: identity })).error!, /not found/);

    // A key is the viewer's own: in flight under it, another viewer still launches.
    const k1 = await ok({ type: "run/launch", config: { workflow: "assistant", input: { session: "a", ms: 600 }, key: "k" }, app: identity });
    assert.equal((await ok({ type: "run/launch", config: { workflow: "assistant", input: { session: "a", ms: 600 }, key: "k" }, app: identity })).existing, true);
    const k2 = (await asOther({ type: "run/launch", config: { workflow: "assistant", input: { session: "a", ms: 600 }, key: "k" }, app: identity })).result;
    assert.notEqual(k2.runId, k1.runId);
    assert.equal(k2.existing, undefined);
    // Readable at once, before its run.start is in the log.
    assert.equal((await ok({ type: "run/get", config: { workflow: "assistant", runId: k1.runId }, app: identity })).runId, k1.runId);
    await ok({ type: "run/get", config: { workflow: "assistant", runId: k1.runId, wait: 10_000 }, app: identity });

    // Taken back: the pages' calls are refused.
    assert.equal(await strut.apps.revoke("bench", "assistant"), true);
    await refused({ type: "run/launch", config: { workflow: "assistant", input: { session: "a" } }, app: identity }, /bench holds no grant of it/);
    await strut.apps.grant("bench", "assistant", { by: "alice" });
  });

  it("runs a granted step as the viewer, whole results; a result past 5 MB is an error naming the cap", async () => {
    const me = await ok({ type: "whoami", config: {}, app: identity });
    assert.deepEqual(me, { app: { name: "bench", version: "v1" }, actor: "viewer", principal: "viewer" });
    await refused({ type: "big", config: {}, app: identity }, /over the 5 MB cap/);
    assert.deepEqual(await store.listRuns("step:whoami"), [], "a read is not kept");
  });

  it("run/launch { key } returns the in-flight run and launches nothing; run/get { wait } holds; a launched run carries origin app and ctx.app", async () => {
    const first = await ok({ type: "run/launch", config: { workflow: "slow-wf", key: "k1" }, app: identity });
    assert.ok(first.runId && !first.existing);
    const again = await ok({ type: "run/launch", config: { workflow: "slow-wf", key: "k1" }, app: identity });
    assert.deepEqual(again, { runId: first.runId, existing: true });
    const live = await ok({ type: "run/get", config: { workflow: "slow-wf", runId: first.runId }, app: identity });
    assert.equal(live.partial, true, JSON.stringify(live).slice(0, 200));
    assert.equal(live.status, "running");
    const done = await ok({ type: "run/get", config: { workflow: "slow-wf", runId: first.runId, wait: 10_000 }, app: identity });
    assert.equal(done.status, "success");
    assert.equal(done.origin, "app");
    assert.deepEqual(done.app, { name: "bench", version: "v1" });
    assert.equal(done.actor, "viewer");
    assert.deepEqual(done.artifacts, []);
    assert.deepEqual(await store.listRuns("slow-wf"), [first.runId], "one run");
    // The key is free once its run ended.
    const third = await ok({ type: "run/launch", config: { workflow: "slow-wf", key: "k1" }, app: identity });
    assert.notEqual(third.runId, first.runId);
    assert.equal(third.existing, undefined);

    // ctx.app inside the launched run's steps.
    const echo = await ok({ type: "run/launch", config: { workflow: "echo-app" }, app: identity });
    const read = await ok({ type: "run/get", config: { workflow: "echo-app", runId: echo.runId, wait: 10_000 }, app: identity });
    assert.deepEqual(read.output, { app: { name: "bench", version: "v1" }, actor: "viewer", principal: "viewer" });
    const start = (await store.getRunEvents("echo-app", echo.runId)).find((e) => e.type === "run.start")!;
    assert.deepEqual([start.origin, start.app, start.actor], ["app", { name: "bench", version: "v1" }, "viewer"]);

    // run/list, run/events, run/workflow, run/files, run/cancel.
    const launched = await ok({ type: "run/launch", config: { workflow: "score-wf", input: { value: 21 } }, app: identity });
    const got = await ok({ type: "run/get", config: { workflow: "score-wf", runId: launched.runId, wait: 10_000 }, app: identity });
    assert.equal(got.output.score, 42);
    assert.equal(got.artifacts[0]?.url, `/artifacts/${launched.runId}/report.txt`);
    const list = await ok({ type: "run/list", config: { workflow: "score-wf" }, app: identity });
    assert.equal(list[0].runId, launched.runId);
    assert.equal("output" in list[0], false, "a list row has no payloads");
    assert.equal(list[0].artifacts[0].id, "report");
    const events = await ok({ type: "run/events", config: { workflow: "score-wf", runId: launched.runId, skip: 1 }, app: identity });
    assert.equal(events[0].type, "step.start");
    assert.equal(events.at(-1).type, "run.end");
    const info = await ok({ type: "run/workflow", config: { workflow: "score-wf" }, app: identity });
    assert.deepEqual([info.name, info.activeVersion, info.input.value.type], ["score-wf", "v1", "number"]);
    const file = await ok({ type: "run/files", config: { workflow: "score-wf", runId: launched.runId, path: "report.txt" }, app: identity });
    assert.deepEqual([file.text, file.mediaType, file.bytes], ["score 42", "text/plain", 8]);
    await refused({ type: "run/files", config: { workflow: "score-wf", runId: launched.runId, path: "../elsewhere" }, app: identity }, /escapes/);
    const toCancel = await ok({ type: "run/launch", config: { workflow: "slow-wf" }, app: identity });
    const cancelled = await ok({ type: "run/cancel", config: { workflow: "slow-wf", runId: toCancel.runId }, app: identity });
    assert.equal(cancelled.ok, true);
    const after = await ok({ type: "run/get", config: { workflow: "slow-wf", runId: toCancel.runId, wait: 10_000 }, app: identity });
    assert.equal(after.status, "cancelled");
  });

  it("run/transcript reads an agent's session the log hands out as a link, on the workflow's grant", async () => {
    const launched = await ok({ type: "run/launch", config: { workflow: "talk-wf" }, app: identity });
    await ok({ type: "run/get", config: { workflow: "talk-wf", runId: launched.runId, wait: 10_000 }, app: identity });
    const events = await ok({ type: "run/events", config: { workflow: "talk-wf", runId: launched.runId }, app: identity });
    const end = events.find((e: any) => e.type === "step.end" && e.path === "talk-wf/a");
    assert.equal(end.messages, undefined, "the log never inlines a session");
    assert.equal(end.transcript, `/workflows/talk-wf/runs/${launched.runId}/transcripts/talk-wf/a`);
    const t = await ok({ type: "run/transcript", config: { workflow: "talk-wf", runId: launched.runId, path: "talk-wf/a" }, app: identity });
    assert.deepEqual(t, {
      path: "talk-wf/a",
      messages: [
        { role: "system", content: "you talk" },
        { role: "user", content: "say it" },
        { role: "assistant", content: [{ type: "text", text: "said it" }] },
      ],
    });
    await refused({ type: "run/transcript", config: { workflow: "talk-wf", runId: launched.runId, path: "talk-wf/nope" }, app: identity }, /No transcript at "talk-wf\/nope"/);
    await refused({ type: "run/transcript", config: { workflow: "talk-wf", runId: launched.runId, path: "talk-wf/a" }, app: appIdentity("strict", "v1") }, /workflow "talk-wf" is not granted/);
    await refused({ type: "run/transcript", config: { workflow: "grader-run", runId: "1", path: "grader-run/a" }, app: identity }, /sealed/);
  });

  it("run/provenance spot-checks a value through a run's raw log, on the workflow's grant", async () => {
    const launched = await ok({ type: "run/launch", config: { workflow: "score-wf", input: { value: 2121 } }, app: identity });
    await ok({ type: "run/get", config: { workflow: "score-wf", runId: launched.runId, wait: 10_000 }, app: identity });
    const score = await ok({ type: "run/provenance", config: { workflow: "score-wf", runId: launched.runId, value: "4,242" }, app: identity });
    assert.deepEqual(score.moments.map((m: any) => [m.kind, m.tool, m.where]), [["read", "score", "step s"]], "the step that made it; the pack only repeats it");
    const input = await ok({ type: "run/provenance", config: { workflow: "score-wf", runId: launched.runId, value: "2121" }, app: identity });
    assert.deepEqual(input.moments.map((m: any) => [m.kind, m.where]), [["read", "the run's input"], ["used", "step s"]]);
    await refused({ type: "run/provenance", config: { workflow: "score-wf", runId: launched.runId }, app: identity }, /needs the thing/);
    await refused({ type: "run/provenance", config: { workflow: "score-wf", runId: "1", value: "4242" }, app: identity }, /not found/);
    await refused({ type: "run/provenance", config: { workflow: "talk-wf", runId: launched.runId, value: "4242" }, app: appIdentity("strict", "v1") }, /workflow "talk-wf" is not granted/);
    await refused({ type: "run/provenance", config: { workflow: "grader-run", runId: "1", value: "4242" }, app: identity }, /sealed/);
  });

  it("a page's jobs are the app's: uploads into one, runs launched under it, a read beside a hold, files on a launch", async () => {
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    // The namespace, pure: idempotent, and a page's job/list prefix can only narrow it.
    assert.equal(appJobId("bench", "library"), "app/bench/library");
    assert.equal(appJobId("bench", "app/bench/library"), "app/bench/library");
    assert.deepEqual(scopeAppJobs("bench", "job/list", {}), { prefix: "app/bench/" });
    assert.deepEqual(scopeAppJobs("bench", "job/list", { prefix: "lib" }), { prefix: "app/bench/lib" });
    assert.deepEqual(scopeAppJobs("bench", "graph/graph-get", { ref_id: "x" }), { ref_id: "x" });

    // An upload lands in the app's job, never over a file there, and is no kept run.
    const up = await ok({ type: "job/upload", config: { job: "library", name: "notes.txt", data: b64("hello") }, app: identity });
    assert.deepEqual(up, { job: "app/bench/library", path: "uploads/notes.txt", name: "notes.txt", mediaType: "text/plain", size: 5 });
    const again = await ok({ type: "job/upload", config: { job: "library", name: "notes.txt", data: `data:text/plain;base64,${b64("again")}` }, app: identity });
    assert.equal(again.path, "uploads/notes-2.txt");
    assert.equal(await readFile(join(jobRoot(dataDir, "app/bench/library"), "uploads/notes.txt"), "utf8"), "hello");
    assert.deepEqual(await store.listRuns("step:job/upload"), [], "the bytes are its input: never kept");
    await refused({ type: "job/upload", config: { job: "library", name: "x.bin", data: "not base64!" }, app: identity }, /not base64/);

    // The page sees only its own jobs, by the short id or the whole one.
    await saveJobUpload(jobRoot(dataDir, "elsewhere"), "elsewhere", { name: "secret.txt", bytes: Buffer.from("no") });
    const listed = await ok({ type: "job/list", config: {}, app: identity });
    assert.deepEqual(listed.jobs.map((j: { job: string }) => j.job), ["app/bench/library"]);
    assert.deepEqual((await ok({ type: "job/list", config: { prefix: "nope" }, app: identity })).jobs, []);
    const view = await ok({ type: "job/get", config: { job: "library" }, app: identity });
    assert.deepEqual(view.files, ["uploads/notes-2.txt", "uploads/notes.txt"]);
    assert.equal((await ok({ type: "job/get", config: { job: "app/bench/library" }, app: identity })).job, "app/bench/library");
    await refused({ type: "job/get", config: { job: "elsewhere" }, app: identity }, /No job "app\/bench\/elsewhere"/);
    await refused({ type: "job/read", config: { job: "elsewhere", path: "uploads/secret.txt" }, app: identity }, /No file/);

    // A run launched under the job reads the upload by its path. Two that do
    // not hold the folder run at once; two that do, one at a time.
    const readers = await Promise.all(
      [1, 2].map(() => ok({ type: "run/launch", config: { workflow: "read-upload", job: "library", input: { file: up.path } }, app: identity })),
    );
    const read = await Promise.all(readers.map((r) => ok({ type: "run/get", config: { workflow: "read-upload", runId: r.runId, wait: 10_000 }, app: identity })));
    assert.deepEqual(read.map((r) => [r.status, r.job, r.output?.text]), [
      ["success", "app/bench/library", "hello"],
      ["success", "app/bench/library", "hello"],
    ]);
    const holders = await Promise.all(
      [1, 2].map(() => ok({ type: "run/launch", config: { workflow: "hold-upload", job: "library", input: { file: up.path } }, app: identity })),
    );
    const held = await Promise.all(holders.map((r) => ok({ type: "run/get", config: { workflow: "hold-upload", runId: r.runId, wait: 10_000 }, app: identity })));
    assert.deepEqual(held.map((r) => r.status).sort(), ["error", "success"]);
    assert.match(held.find((r) => r.status === "error")!.error.message, /job_busy:/);

    // Deleting: an upload, by its path; nothing outside uploads/.
    assert.deepEqual(await ok({ type: "job/delete-upload", config: { job: "library", path: again.path }, app: identity }), { job: "app/bench/library", path: again.path, removed: true });
    assert.equal((await ok({ type: "job/delete-upload", config: { job: "library", path: again.path }, app: identity })).removed, false);
    await refused({ type: "job/delete-upload", config: { job: "library", path: "plan.md" }, app: identity }, /only a file under uploads\//);
    await refused({ type: "job/delete-upload", config: { job: "library", path: "uploads/../../elsewhere.json" }, app: identity }, /escapes|only a file under uploads/);

    // A one-shot launch takes its files on the run: saved under its
    // artifacts, handed to its steps, never in what the log keeps.
    const one = await ok({ type: "run/launch", config: { workflow: "attach-wf", attachments: [{ name: "a.txt", data: b64("hi") }] }, app: identity });
    const done = await ok({ type: "run/get", config: { workflow: "attach-wf", runId: one.runId, wait: 10_000 }, app: identity });
    assert.deepEqual(done.output.attachments, [{ name: "a.txt", mediaType: "text/plain", size: 2, path: "attachments/a.txt" }]);
    const start = (await store.getRunEvents("attach-wf", one.runId)).find((e) => e.type === "run.start")!;
    assert.deepEqual(start.attachments, [{ name: "a.txt", mediaType: "text/plain", size: 2, path: "attachments/a.txt" }]);
    assert.ok(!JSON.stringify(await store.getRunEvents("attach-wf", one.runId)).includes(b64("hi")), "no bytes in the log");
    const file = await ok({ type: "run/files", config: { workflow: "attach-wf", runId: one.runId, path: "attachments/a.txt" }, app: identity });
    assert.equal(file.text, "hi");
    await refused({ type: "run/launch", config: { workflow: "attach-wf", attachments: [{ name: "big.png", data: Buffer.alloc(6 * 1024 * 1024).toString("base64") }] }, app: identity }, /big\.png is 6\.0 MB; the limit is 5\.0 MB/);
  });

  it("job/file: a file of any size and kind out of the app's job in parts, each within one answer; never another job's, and never an agent's", async () => {
    // A recording sent in parts, as the kit sends one, and read back the same way.
    const film = Buffer.alloc(2 * JOB_FILE_PART_BYTES + 12_345).map((_, i) => (i * 7) % 251);
    let upload: string | undefined;
    for (let at = 0; at < film.length; at += UPLOAD_PART_BYTES) {
      upload = (await ok({ type: "app/upload", config: { ...(upload ? { upload } : {}), at, data: film.subarray(at, at + UPLOAD_PART_BYTES).toString("base64") }, app: identity })).upload;
    }
    const { path } = await ok({ type: "job/upload", config: { job: "films", name: "take.mov", mediaType: "video/quicktime", upload }, app: identity });
    const parts: Buffer[] = [];
    const versions = new Set<string>();
    for (let at = 0; at < film.length; ) {
      const part = await ok({ type: "job/file", config: { job: "films", path, at }, app: identity });
      assert.deepEqual([part.path, part.mediaType, part.size, part.at], ["uploads/take.mov", "video/quicktime", film.length, at]);
      versions.add(part.version);
      parts.push(Buffer.from(part.data, "base64"));
      at += parts.at(-1)!.length;
    }
    assert.deepEqual(parts.map((p) => p.length), [JOB_FILE_PART_BYTES, JOB_FILE_PART_BYTES, 12_345]);
    assert.ok(Buffer.concat(parts).equals(film), "the same bytes");
    assert.equal(versions.size, 1);
    assert.deepEqual(await store.listRuns("step:job/file"), [], "a read is never kept");

    // Written again: another version, so a page never joins two files.
    await writeFile(join(jobRoot(dataDir, "app/bench/films"), path), "short");
    const again = await ok({ type: "job/file", config: { job: "films", path }, app: identity });
    assert.deepEqual([again.size, Buffer.from(again.data, "base64").toString(), versions.has(again.version)], [5, "short", false]);
    assert.equal((await ok({ type: "job/file", config: { job: "films", path, at: 5 }, app: identity })).data, "", "the end");
    await refused({ type: "job/file", config: { job: "films", path, at: 6 }, app: identity }, /is 5 bytes, and this part starts at 6/);

    await saveJobUpload(jobRoot(dataDir, "elsewhere"), "elsewhere", { name: "theirs.mov", bytes: Buffer.from("no") });
    await refused({ type: "job/file", config: { job: "elsewhere", path: "uploads/theirs.mov" }, app: identity }, /No file "uploads\/theirs.mov" in job "app\/bench\/elsewhere"/);
    await refused({ type: "job/file", config: { job: "films", path: "../elsewhere/uploads/theirs.mov" }, app: identity }, /escapes/);
    await refused({ type: "job/file", config: { job: "films", path: "uploads" }, app: identity }, /No file "uploads"/);
    await refused({ type: "job/file", config: { job: "films", path }, app: appIdentity("strict", "v1") }, /step "job\/file" is not granted/);
    // Megabytes of base64 are nothing for a model: only a page's own call.
    const agents = await runSingleStep("job/file", registry, strut.services, { config: { job: "app/bench/films", path } });
    assert.match(agents.error!.message, /only from an app's page/);
  });

  it("app/report-error is always granted and kept; app/get reads the app's errors back", async () => {
    const r = await ok({ type: "app/report-error", config: { message: "boom", stack: "at x" }, app: appIdentity("strict", "v1") });
    assert.equal(r.ok, true);
    const kept = await store.listRuns("step:app/report-error");
    assert.equal(kept.length, 1);
    const summary = (await store.getRunSummary("step:app/report-error", kept[0]!))!;
    assert.deepEqual([summary.actor, summary.app], ["viewer", { name: "strict", version: "v1" }]);
    const view = (await strut.apps.get("strict"))!;
    assert.equal(view.errors?.length, 1);
    assert.deepEqual([view.errors![0]!.message, view.errors![0]!.stack, view.errors![0]!.version, view.errors![0]!.actor, view.errors![0]!.runId], ["boom", "at x", "v1", "viewer", kept[0]]);
    assert.deepEqual((await strut.apps.get("bench"))!.errors, [], "another app's errors are its own");
    const http = await strut.app.request("/apps/strict", { headers: auth });
    assert.equal(((await http.json()) as { errors: unknown[] }).errors.length, 1, "on the route too");
  });

  it("app/state is always granted and never kept: one state per app and viewer, null removes a key, over the cap refused with nothing written; gone with the app", async () => {
    const strict = appIdentity("strict", "v1");
    assert.deepEqual(await ok({ type: "app/state", config: {}, app: strict }), { state: {} });
    assert.deepEqual(await ok({ type: "app/state", config: { set: { tab: "runs", draft: "hi" } }, app: strict }), { state: { tab: "runs", draft: "hi" } });
    assert.deepEqual(await ok({ type: "app/state", config: { set: { draft: null, n: 3 } }, app: strict }), { state: { tab: "runs", n: 3 } });
    assert.deepEqual(await ok({ type: "app/state", config: {}, app: identity }), { state: {} }, "another app's is its own");
    const other = buildAppTools({ apps: strut.apps, registry, services: strut.services, actor: "someone-else", runStepDeps: { store, workspace: strut.workspace } });
    const theirs = (await (other[STEP_RUN_TOOL] as any).execute({ type: "app/state", config: {}, app: strict }, { toolCallId: "t", messages: [] })) as { result?: any };
    assert.deepEqual(theirs.result, { state: {} }, "another viewer's is theirs");
    await refused({ type: "app/state", config: { set: { big: "x".repeat(300 * 1024) } }, app: strict }, /over the 256 KB cap/);
    assert.deepEqual(await ok({ type: "app/state", config: {}, app: strict }), { state: { tab: "runs", n: 3 } }, "nothing written");
    assert.deepEqual(await store.listRuns("step:app/state"), [], "never a kept run");
    const direct = await runStep("app/state", registry, strut.services, { config: {} }, { store });
    assert.match(direct.error?.message ?? "", /runs only from an app's page/);

    const dir = join(root, "apps", "notes");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "app.yaml"), "title: Notes\n");
    await writeFile(join(dir, "src", "App.tsx"), APP_TSX);
    assert.ok((await strut.apps.publish(dir, "notes", { surface: "person" })).ok);
    await ok({ type: "app/state", config: { set: { tab: "a" } }, app: appIdentity("notes", "v1") });
    assert.equal(await strut.apps.delete("notes"), true);
    await assert.rejects(stat(join(dataDir, "apps", "notes", ".state")), { code: "ENOENT" });
    assert.ok((await strut.apps.publish(dir, "notes", { surface: "person" })).ok);
    assert.deepEqual(await ok({ type: "app/state", config: {}, app: appIdentity("notes", "v1") }), { state: {} }, "a new app of the name starts with none");
  });

  // A declared type going through, kept, is graph-types.test.ts's: only a
  // Neo4j graph registers an app's types.
  it("a graph write is refused on an undeclared type, and on one strut keeps for itself whatever the manifest says — a create by type, an edit of a Concept by ref_id, a templated type, an edge by ref", { skip: backend.skip }, async () => {
    const nodes = appIdentity("nodes", "v1");
    await refused({ type: "graph/create-node", config: { node_type: "Invoice", node_data: { name: "X" } }, app: nodes }, /write on "Invoice" is refused: this app declares no graph types/);
    await refused({ type: "graph/create-node", config: { node_type: "Concept", node_data: { name: "X" } }, app: nodes }, /write on "Concept" is refused: Concept is this server's notes/);
    await refused({ type: "graph/edit-node", config: { ref_id: conceptRef, node_data: { description: "edited" } }, app: nodes }, /write on "Concept" is refused: Concept is this server's notes/);
    await refused({ type: "graph/delete-node", config: { ref_id: conceptRef }, app: nodes }, /write on "Concept" is refused/);
    await refused({ type: "graph/create-node", config: { node_type: "StrutRun", node_data: {} }, app: nodes }, /StrutRun is one of strut's own types/);
    await refused({ type: "graph/create-node", config: { node_type: "Evidence", node_data: {} }, app: nodes }, /Evidence is the claims layer's/);
    await refused({ type: "graph/edit-node", config: { ref_id: "no-such-node", node_data: {} }, app: nodes }, /no node no-such-node/);
    await refused({ type: "graph/create-node", config: { node_type: "{{ input.t }}", node_data: {} }, app: identity }, /literal value, not a template/);
    await refused({ type: "graph/delete-edge", config: { edge_ref_id: "e1" }, app: identity }, /locate the edge by its endpoints/);
    await refused({ type: "graph/create-schema", config: {}, app: identity }, /not a thing a page does/);
    assert.deepEqual(await store.listRuns("step:graph/create-node"), [], "a refusal keeps nothing");
    // A read of the graph is not kept either.
    const read = await ok({ type: "graph/graph-get", config: { ref_id: conceptRef }, app: identity });
    assert.equal(read.node_type, "Concept");
    assert.deepEqual(await store.listRuns("step:graph/graph-get"), []);
  });

  it("is listed app-only on both MCP doors and called through them as the connection's actor; a refusal is an error result", async () => {
    for (const door of ["/mcp", "/mcp/builder"]) {
      const listed = await rpc(door, "tools/list", {});
      const tool = listed.result.tools.find((t: { name: string }) => t.name === STEP_RUN_TOOL);
      assert.ok(tool, `${door} lists step_run`);
      assert.deepEqual(tool._meta, APP_TOOL_META[STEP_RUN_TOOL]);
      assert.deepEqual(tool._meta.ui.visibility, ["app"]);
      assert.deepEqual(tool.inputSchema.required, ["type", "app"]);
      assert.ok(listed.result.tools.every((t: { name: string; _meta?: unknown }) => t.name === STEP_RUN_TOOL || t._meta === undefined), "no other tool carries the flag");
    }
    const called = await rpc("/mcp", "tools/call", { name: STEP_RUN_TOOL, arguments: { type: "whoami", config: {}, app: identity } });
    assert.equal(called.result.isError, undefined, JSON.stringify(called));
    // The key is an admin's scope: the page's viewer is an admin here (`AppRef.admin`).
    assert.deepEqual(called.result.structuredContent, { app: { name: "bench", version: "v1", admin: true }, actor: "viewer", principal: "viewer" });
    assert.deepEqual(JSON.parse(called.result.content[0].text), called.result.structuredContent);
    const list = await rpc("/mcp/builder", "tools/call", { name: STEP_RUN_TOOL, arguments: { type: "run/list", config: { workflow: "echo-app" }, app: identity } });
    assert.ok(Array.isArray(JSON.parse(list.result.content[0].text)), "an array result rides as text");
    const bad = await rpc("/mcp", "tools/call", { name: STEP_RUN_TOOL, arguments: { type: "whoami", config: {}, app: "forged" } });
    assert.equal(bad.result.isError, true);
    assert.match(JSON.parse(bad.result.content[0].text).error, /not a valid app identity/);
    const failed = await rpc("/mcp", "tools/call", { name: STEP_RUN_TOOL, arguments: { type: "run/get", config: { workflow: "score-wf", runId: "nope" }, app: identity } });
    assert.equal(failed.result.isError, true);
    assert.match(JSON.parse(failed.result.content[0].text).error, /not found/);
  });

  it("the viewer is an admin only on full scope: an admin's session is, a member's session and a person token are not (plans/member-rights.md)", async () => {
    const json = { "content-type": "application/json" };
    const appOn = async (headers: Record<string, string>) => {
      const res = await strut.app.request("/mcp", {
        method: "POST",
        headers: { ...json, accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type: "whoami", config: {}, app: identity } } }),
      });
      const text = await res.text();
      assert.equal(res.status, 200, text);
      return sseResult(text).result.structuredContent as { app: Record<string, unknown>; actor: string };
    };
    const session = async (actor: string, role: "admin" | "member") => {
      const minted = await strut.app.request("/auth/ticket", { method: "POST", headers: { ...json, ...auth }, body: JSON.stringify({ actor, role }) });
      const { ticket } = (await minted.json()) as { ticket: string };
      const traded = await strut.app.request("/auth/session", { method: "POST", headers: { ...json, "x-strut-ui": "1" }, body: JSON.stringify({ ticket }) });
      assert.equal(traded.status, 200);
      return { cookie: traded.headers.get("set-cookie")!.split(";")[0]!, "x-strut-ui": "1" };
    };
    const admin = await appOn(await session("ada", "admin"));
    assert.deepEqual([admin.actor, admin.app["admin"]], ["ada", true]);
    const member = await appOn(await session("mo", "member"));
    assert.deepEqual([member.actor, member.app["admin"]], ["mo", undefined]);
    const peerKey = process.env["STRUT_PEER_KEY"];
    process.env["STRUT_PEER_KEY"] = "apps-door-peer";
    try {
      const person = await appOn({ authorization: `Bearer ${personToken("pat")!.token}` });
      assert.deepEqual([person.actor, person.app["admin"]], ["pat", undefined]);
    } finally {
      if (peerKey === undefined) delete process.env["STRUT_PEER_KEY"];
      else process.env["STRUT_PEER_KEY"] = peerKey;
    }
  });

  it("every call is counted per app: GET /apps/:name/usage, a warning on the version that caused it, its count on GET /apps, the brief on app/get", async () => {
    // Through the door: counted by the server's monitor, as the viewer.
    await rpc("/mcp", "tools/call", { name: STEP_RUN_TOOL, arguments: { type: "whoami", config: {}, app: appIdentity("strict", "v1") } });
    const before = (await (await strut.app.request("/apps/strict/usage", { headers: auth })).json()) as AppUsage;
    assert.equal(before.app, "strict");
    const whoami = before.types.find((t) => t.type === "whoami");
    assert.deepEqual([whoami?.calls, whoami?.errors, whoami?.bytes], [1, 1, 0], "a refusal counts as a failure");
    assert.equal(before.minutes.length, 60);
    // One page, one call per item: a fan-out warning on bench@v1 (110 calls,
    // so a 10 s window boundary between them leaves one side over the rule).
    const counted = buildAppTools({ apps: strut.apps, registry, services: strut.services, actor: "viewer", runStepDeps: { store, workspace: new FileWorkspaceStore(dataDir) }, monitor: strut.appMonitor });
    for (let i = 0; i < 110; i++) await (counted[STEP_RUN_TOOL] as any).execute({ type: "whoami", config: { item: i }, app: identity }, { toolCallId: "t", messages: [] });
    const usage = (await (await strut.app.request("/apps/bench/usage", { headers: auth })).json()) as AppUsage;
    const fanout = usage.warnings.find((w) => w.kind === "fanout");
    assert.ok(fanout, JSON.stringify(usage.warnings));
    assert.deepEqual([fanout.version, fanout.type], ["v1", "whoami"]);
    assert.ok(fanout.peak >= 55 && fanout.distinct! >= 25, JSON.stringify(fanout));
    assert.ok(usage.types.find((t) => t.type === "whoami")!.bytes > 0);
    const listed = ((await (await strut.app.request("/apps", { headers: auth })).json()) as { apps: Array<{ name: string; warnings?: number }> }).apps;
    assert.equal(listed.find((a) => a.name === "bench")?.warnings, 1);
    assert.equal(listed.find((a) => a.name === "strict")?.warnings, undefined);
    assert.equal((await strut.apps.get("bench"))!.usage?.warnings[0]?.kind, "fanout", "the builder reads it through app/get");
    assert.equal((await strut.app.request("/apps/ghost/usage", { headers: auth })).status, 404);
  });

  it("an app's week of use (src/usage.ts): on app/list and app/get, and over HTTP for a member as for an admin, never for another strut", async () => {
    const said = "2 people on 1 of the last 7 days; public page loaded 3 times";
    await strut.workspace.setAppUsageWeek!("strict", said);
    const step = async (type: string, config: Record<string, unknown>) => (await runStep(type, registry, strut.services, { config, actor: "viewer" }, { store })).output as any;
    assert.equal((await step("app/list", {})).apps.find((a: { name: string }) => a.name === "strict").usageWeek, said);
    assert.equal((await step("app/get", { name: "strict" })).usageWeek, said);
    const read = async (headers: Record<string, string>) => {
      const list = (await (await strut.app.request("/apps", { headers })).json()) as { apps: Array<{ name: string; usageWeek?: string }> };
      const one = (await (await strut.app.request("/apps/strict", { headers })).json()) as { name: string; usageWeek?: string };
      assert.equal(one.name, "strict", JSON.stringify(one));
      return [list.apps.find((a) => a.name === "strict")!.usageWeek, one.usageWeek];
    };
    assert.deepEqual(await read(auth), [said, said]);
    assert.deepEqual(await read({ authorization: `Bearer ${personToken("tom-1")!.token}` }), [said, said]);
    await withPeerKey(async (peer) => assert.deepEqual(await read({ ...peer, "x-strut-actor": "viewer" }), [undefined, undefined]));
    await strut.workspace.setAppUsageWeek!("strict", null);
  });

  it("whose use a call is: a member who starts a run or writes used the app, one whose page only reads did not; strut's own look marks the run it starts; a visitor's made-up step names are one", async () => {
    const calls: AppCall[] = [];
    const monitor = { record: (c: AppCall) => void calls.push(c) };
    const deps = { apps: strut.apps, registry, services: strut.services, runStepDeps: { store, workspace }, monitor };
    const as = (more: object) => async (type: string, config: Record<string, unknown>) =>
      (await (buildAppTools({ ...deps, ...more })[STEP_RUN_TOOL] as any).execute({ type, config, app: identity }, { toolCallId: "t", messages: [] })) as { error?: string; result?: any };
    const member = as({ actor: "ann" });
    await member("run/list", { workflow: "score-wf" });
    await member("app/report-error", { message: "boom" });
    const { runId } = (await member("run/launch", { workflow: "score-wf", input: { value: 1 } })).result;
    assert.ok((await member("run/launch", { workflow: "ghost-wf" })).error);
    assert.deepEqual(calls.map((c) => [c.type, c.from, c.did]), [["run/list", "member", undefined], ["app/report-error", "member", undefined], ["run/launch", "member", true], ["run/launch", "member", undefined]]);
    const using = ["sqlite/exec", "graph/create-node", "run/launch", "run/cancel", "automation/create", "automation/update", "automation/delete", "job/upload", "job/delete-upload", "app/upload"];
    const reading = ["graph/find", "app/state", "run/list", "run/get", "automation/list", "job/get", "app/get"];
    for (const type of [...using, ...reading]) {
      assert.ok(registry[type], `${type} is a step`);
      assert.equal(usesApp(type, registry), using.includes(type), type);
    }

    const looked = (await as({ actor: "ann", notUse: true })("run/launch", { workflow: "score-wf", input: { value: 1 } })).result.runId;
    const settled = async (id: string) => {
      for (let i = 0; i < 100 && !(await store.getRunSummary("score-wf", id)); i++) await sleep(20);
      return (await store.getRunSummary("score-wf", id))!;
    };
    assert.equal((await settled(looked)).app?.use, false);
    assert.equal((await settled(runId)).app?.use, undefined);

    calls.length = 0;
    const visitor = as({ visitor: { identity: appOfIdentity, refusal: async () => "not here" } });
    for (const name of ["a", "b"]) await visitor(`made-up/${name.repeat(5000)}`, {});
    await visitor("whoami", {});
    assert.deepEqual(calls.map((c) => [c.type, c.from, c.error?.includes("made-up")]), [["(no such step)", "visitor", undefined], ["(no such step)", "visitor", undefined], ["whoami", "visitor", false]]);
  });

  it("nobody reads who uses an app: a member, its owner, an admin and another strut, at every door that reads the graph or the app", { skip: backend.skip }, async () => {
    const dir = join(root, "apps", "bench");
    assert.ok((await strut.apps.publish(dir, "watched", { surface: "person", actor: "olga" })).ok);
    const inGraph = new GraphWorkspaceStore(graph!, { materializeDir: join(root, "graph-steps") });
    await inGraph.publishApp("watched", "h1", manifestSchema.parse({ title: "Watched" }));
    const json = { "content-type": "application/json" };
    const session = async (actor: string, role: "admin" | "member") => {
      const { ticket } = (await (await strut.app.request("/auth/ticket", { method: "POST", headers: { ...json, ...auth }, body: JSON.stringify({ actor, role }) })).json()) as { ticket: string };
      const traded = await strut.app.request("/auth/session", { method: "POST", headers: { ...json, "x-strut-ui": "1" }, body: JSON.stringify({ ticket }) });
      return { cookie: traded.headers.get("set-cookie")!.split(";")[0]!, "x-strut-ui": "1" };
    };
    // Two members open it, as each opens any app.
    for (const who of ["wanda-opened-it", "walt-opened-it"]) {
      const res = await strut.app.request("/apps/watched/v1/files/dist/index.html", { headers: await session(who, "member") });
      assert.equal(res.status, 200);
    }
    const pass = createUsagePass({
      backend: graph!, store, monitor: strut.appMonitor, isTestPerson: () => false,
      workspace: { setAppUsageWeek: async (name, said) => void (name === "watched" && (await Promise.all([strut.workspace, inGraph].map((w) => w.setAppUsageWeek!(name, said))))) },
    });
    await pass.run();
    const said = "2 people opened it or did something in it on 1 of the last 7 days";
    assert.equal((await strut.workspace.getApp("watched"))!.usageWeek, said);
    // Nor the disk, which a job's shell reads: a tag each, another on another app.
    const kept = join(dataDir, "apps", "watched", ".usage");
    const day = (await Promise.all((await readdir(kept)).map((f) => readFile(join(kept, f), "utf8")))).join("");
    assert.doesNotMatch(day, /wanda-opened|walt-opened/);
    assert.ok(day.includes(appUserTag("watched", "wanda-opened-it")), day);
    assert.notEqual(appUserTag("watched", "wanda-opened-it"), appUserTag("bench", "wanda-opened-it"));

    const d = graph!.dialect;
    const [{ ref }] = (await graph!.query(`MATCH ${d.node("a", "StrutApp", { name: "$name" })} RETURN a.ref_id AS ref`, { name: "watched" })) as [{ ref: string }];
    const [{ line }] = (await graph!.query(`MATCH ${d.node("u", "Usage", { usage_subject: "$s" })} RETURN u.ref_id AS line`, { s: "app:watched" })) as [{ line: string }];
    const reads: Array<[string, Record<string, unknown>]> = [
      ["graph/graph-get", { ref_id: ref }],
      ["graph/graph-get", { ref_id: ref, children: "USED" }],
      ["graph/graph-get", { ref_id: line }],
      ["graph/graph-get-batched", { ref_ids: [ref, line] }],
      ["graph/graph-neighbors", { ref_id: ref }],
      ["graph/graph-neighbors", { ref_id: ref, node_type: ["Person", "Usage"] }],
      ["graph/graph-edges", { ref_ids: [ref, line] }],
      ["graph/graph-search", { q: "watched opened it", type: "StrutApp" }],
      ["graph/graph-search", { q: "wanda-opened-it" }],
      ["graph/find", { node_type: "Usage" }],
      ["graph/find", { node_type: "Person" }],
      ["graph/query", { cypher: "MATCH (n) RETURN n" }],
      ["graph/query", { cypher: "MATCH (a)-[r]-(b) WHERE a.ref_id = $ref RETURN a, r, b", params: { ref } }],
      ["app/get", { name: "watched" }],
    ];
    const page = appIdentity("watched", "v1");
    const token = (actor: string) => ({ authorization: `Bearer ${personToken(actor)!.token}` });
    /** Every read, from the app's page in this caller's hands. */
    const fromPage = (headers: Record<string, string>) => Promise.all(reads.map(async ([type, config]) => {
      const res = await strut.app.request("/mcp", {
        method: "POST",
        headers: { ...json, accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type, config, app: page } } }),
      });
      return JSON.stringify(sseResult(await res.text()).result);
    }));
    /** Every read, by the assistant of the person its run is for. */
    const byAssistant = (actor: string) => Promise.all([...reads, ["app/list", {}] as const].map(async ([type, config]) => JSON.stringify((await runStep(type, registry, strut.services, { config, actor }, { store })).output)));
    const overHttp = (headers: Record<string, string>) => Promise.all(
      ["/apps", "/apps/watched", "/apps/watched/usage", "/apps/watched/versions", `/graph/get?ref_id=${ref}&children=USED`, `/graph/get?ref_id=${line}`, `/graph/nodes/${ref}`, `/graph/nodes/${line}`, "/graph/names?type=Person&q=wa", "/graph/names?type=Usage&q=watched", "/graph/changes"]
        .map(async (path) => (await strut.app.request(path, { headers })).text()),
    );
    const got: Record<string, string[]> = {
      "page: a member": await fromPage(await session("mo", "member")),
      "page: a member's token": await fromPage(token("mo")),
      "page: the owner": await fromPage(await session("olga", "member")),
      "page: an admin": await fromPage(await session("ada", "admin")),
      "assistant: a member": await byAssistant("mo"),
      "assistant: the owner": await byAssistant("olga"),
      "http: a member": await overHttp(token("mo")),
      "http: an admin": await overHttp(await session("ada", "admin")),
      "http: the key": await overHttp(auth),
      "http: another strut": await withPeerKey(overHttp),
    };
    for (const [who, answers] of Object.entries(got)) {
      const all = answers.join("\n");
      assert.match(all, /watched/, `${who} read the app`);
      assert.doesNotMatch(all, /wanda-opened|walt-opened/, who);
      if (who !== "http: another strut") assert.ok(all.includes(said), `${who} reads the total`);
    }
  });

  it("what visitors' pages said went wrong is for the app's owner and an admin, on every door", async () => {
    // An app with an owner: `olga`, who published it.
    const made = await strut.apps.publish(join(root, "apps", "autos"), "owned", { surface: "person", actor: "olga" });
    assert.ok(made.ok, made.ok ? "" : made.errors.join("\n"));
    const bench = appIdentity("bench", "v1");
    /** What each reader got: the messages, or none. */
    const readers = async () => {
      const json = { "content-type": "application/json" };
      const session = async (actor: string, role: "admin" | "member") => {
        const { ticket } = (await (await strut.app.request("/auth/ticket", { method: "POST", headers: { ...json, ...auth }, body: JSON.stringify({ actor, role }) })).json()) as { ticket: string };
        const traded = await strut.app.request("/auth/session", { method: "POST", headers: { ...json, "x-strut-ui": "1" }, body: JSON.stringify({ ticket }) });
        return { cookie: traded.headers.get("set-cookie")!.split(";")[0]!, "x-strut-ui": "1" };
      };
      const token = (actor: string) => ({ authorization: `Bearer ${personToken(actor)!.token}` });
      const seen = (body: any) => {
        assert.equal(body.name, "owned", JSON.stringify(body).slice(0, 300));
        return body.visitorErrors ?? "none";
      };
      const http = async (headers: Record<string, string>) => seen(await (await strut.app.request("/apps/owned", { headers })).json());
      // `app/get` from another app's page, which grants it.
      const page = async (headers: Record<string, string>) => {
        const res = await strut.app.request("/mcp", {
          method: "POST",
          headers: { ...json, accept: "application/json, text/event-stream", ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type: "app/get", config: { name: "owned" }, app: bench } } }),
        });
        return seen(sseResult(await res.text()).result.structuredContent);
      };
      // An assistant's own call, for the person its run is for.
      const step = async (actor: string) => seen((await runStep("app/get", registry, strut.services, { config: { name: "owned" }, actor }, { store })).output);
      return {
        "http: the key": await http(auth),
        "http: an admin": await http(await session("ada", "admin")),
        "http: the owner": await http(token("olga")),
        "http: a member": await http(token("mo")),
        "http: another strut": await withPeerKey((peer) => http(peer)),
        "http: another strut, naming the owner": await withPeerKey((peer) => http({ ...peer, "x-strut-actor": "olga" })),
        "page: an admin": await page(await session("ada", "admin")),
        "page: the owner": await page(await session("olga", "member")),
        "page: a member": await page(await session("mo", "member")),
        "page: a member's token": await page(token("mo")),
        "assistant: the owner": await step("olga"),
        "assistant: a member": await step("mo"),
      };
    };
    assert.deepEqual(new Set(Object.values(await readers())), new Set(["none"]), "nothing said yet");
    strut.appMonitor.record({ app: "owned", version: "v1", type: "app/report-error", config: { message: "x is\nundefined" }, from: "visitor", log: false, status: "ok", ms: 1, bytes: 1 });
    const said = ["x is undefined"];
    assert.deepEqual(await readers(), {
      "http: the key": said, "http: an admin": said, "http: the owner": said, "http: a member": "none",
      "http: another strut": "none", "http: another strut, naming the owner": "none",
      "page: an admin": said, "page: the owner": said, "page: a member": "none", "page: a member's token": "none",
      "assistant: the owner": said, "assistant: a member": "none",
    });
  });

  it("every call is logged for its viewer (plans/app-calls.md): app/calls reads the run's own person's calls on an app, with strut's time before each step, and nobody else's", async () => {
    const since = new Date().toISOString();
    // Through the door, as the key's actor `viewer`: the door stamps when the request arrived.
    await rpc("/mcp", "tools/call", { name: STEP_RUN_TOOL, arguments: { type: "whoami", config: { from: "door" }, app: identity } });
    const theirs = buildAppTools({ apps: strut.apps, registry, services: strut.services, actor: "someone-else", runStepDeps: { store, workspace: strut.workspace }, monitor: strut.appMonitor });
    await (theirs[STEP_RUN_TOOL] as any).execute({ type: "whoami", config: { from: "theirs" }, app: identity }, { toolCallId: "t", messages: [] });
    const read = async (actor: string, config: Record<string, unknown>) => {
      const r = await runStep("app/calls", registry, strut.services, { config, actor }, { store });
      if (r.status !== "success") throw new Error(r.error?.message);
      return r.output as { app: string; calls: Array<{ type: string; status: string; config?: string; ms: number; doorMs?: number; t: number }> };
    };
    const mine = await read("viewer", { name: "bench", since });
    assert.deepEqual(mine.calls.map((c) => [c.type, c.status, c.config, c.t]), [["whoami", "ok", '{"from":"door"}', 0]]);
    assert.ok(mine.calls[0]!.doorMs! >= 0 && mine.calls[0]!.ms >= 0, JSON.stringify(mine));
    assert.deepEqual((await read("someone-else", { name: "bench", since })).calls.map((c) => [c.config, c.doorMs]), [['{"from":"theirs"}', undefined]], "their own alone; a call no door stamped has no doorMs");
    await assert.rejects(read("viewer", { name: "ghost" }), /App "ghost" not found/);
    await assert.rejects(read("viewer", { name: "bench", since: "yesterday" }), /not a time/);
  });

  it("a call reads the app's record once and never its files, its workflows or the error reports; a publish, a delete and a write straight to the store are seen by the next call", async () => {
    const dir = join(root, "apps", "probe");
    const WHOAMI = "title: Probe\ngrants:\n  workflows: [score-wf]\n  steps: [whoami]\n";
    const NAP = "title: Probe\ngrants:\n  steps: [nap]\n";
    const publish = async (manifest: string) => {
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, "app.yaml"), manifest, "utf8");
      await writeFile(join(dir, "src", "App.tsx"), APP_TSX, "utf8");
      const r = await strut.apps.publish(dir, "probe", { surface: "person" });
      assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
      return r.version;
    };
    const whoami = (version: string) => ({ type: "whoami", config: {}, app: appIdentity("probe", version) });
    const nap = (version: string) => ({ type: "nap", config: { ms: 0 }, app: appIdentity("probe", version) });
    assert.equal(await publish(WHOAMI), "v1");
    // On a graph the publish is a history touch, whose snapshot a second later
    // reads every app's record: take it now, so only the door's reads count.
    await strut.history?.settle();

    const spy = {
      record: mock.method(workspace, "getApp"),
      // The one way to a version's directory: its files are listed, hashed and read from there.
      files: mock.method(workspace, "materializeAppVersion"),
      workflows: mock.method(workspace, "getWorkflowMetadata"),
      hashes: mock.method(workspace, "getActiveStepHashes"),
      reports: mock.method(store, "listRuns"),
      summaries: mock.method(store, "getRunSummary"),
    };
    try {
      for (let i = 0; i < 5; i++) assert.equal((await ok(whoami("v1"))).app.name, "probe");
      assert.equal(spy.record.mock.callCount(), 1, "the app's record: read by the first call, remembered for the rest");
      assert.equal(spy.files.mock.callCount(), 0, "never the version's directory");
      assert.equal(spy.workflows.mock.callCount(), 0, "never the granted workflows");
      assert.equal(spy.reports.mock.callCount() + spy.summaries.mock.callCount(), 0, "never the error reports");
      assert.equal(spy.hashes.mock.callCount(), 0, "a call that leaves no run records no step hashes");
      // The full view still reads all of it.
      await ok({ type: "app/report-error", config: { message: "boom" }, app: appIdentity("probe", "v1") });
      const view = (await strut.apps.get("probe"))!;
      assert.deepEqual([view.stale, view.errors?.length], [false, 1]);
      assert.ok(spy.files.mock.callCount() > 0 && spy.reports.mock.callCount() > 0);
    } finally {
      for (const m of Object.values(spy)) m.mock.restore();
    }

    // A publish: the live version moves, and each version's page is held to its own manifest.
    assert.equal((await strut.apps.manifestOf("probe"))?.version, "v1");
    assert.equal(await publish(NAP), "v2");
    assert.equal((await strut.apps.manifestOf("probe"))?.version, "v2");
    await refused(whoami("v2"), /"whoami" is not granted/);
    assert.deepEqual(await ok(nap("v2")), { slept: 0 });
    await ok(whoami("v1"));
    await refused(nap("v1"), /"nap" is not granted/);

    // A delete: gone for the next call. The name's next publish is v1 again,
    // with another manifest — what v1's page is then held to.
    assert.equal(await strut.apps.delete("probe"), true);
    await refused(whoami("v1"), /no app probe@v1/);
    assert.equal(await strut.apps.manifestOf("probe"), null);
    assert.equal(await publish(NAP), "v1");
    await refused(whoami("v1"), /"whoami" is not granted/);
    await ok(nap("v1"));

    // A write straight to the store, past the capability (a seed, a package install).
    const direct = parseManifest(WHOAMI);
    assert.ok(direct.ok);
    assert.equal(await strut.workspace.deleteApp("probe"), true);
    await refused(nap("v1"), /no app probe@v1/);
    assert.deepEqual(await strut.workspace.publishApp("probe", "direct-hash", direct.manifest), { version: "v1", changed: true });
    await ok(whoami("v1"));
    await refused(nap("v1"), /"nap" is not granted/);
    await strut.apps.delete("probe");
  });

  it("the builder gets the app/* steps as named tools and the editor, sandboxed to its data directory", async () => {
    const workspace = new FileWorkspaceStore(dataDir);
    const builder = buildTools({ workspace, registry, store, getRegistry: async () => registry, services: strut.services, dataDir, shell: { cwd: dataDir } });
    for (const name of ["app_list", "app_get", "app_init", "app_checkout", "app_build", "app_publish", "str_replace_based_edit_tool", "bash"]) assert.ok(builder[name], name);
    const run = async (name: string, input: unknown) => (await (builder[name] as any).execute(input, { toolCallId: "t", messages: [] })) as any;
    const made = await run("app_init", { path: "scratch/apps/mini" });
    // Its real path (macOS's tmpdir is behind a link).
    assert.equal(made.path, await realpath(join(dataDir, "scratch", "apps", "mini")), "an app path resolves against the data directory with no run");
    const viewed = await run("str_replace_based_edit_tool", { command: "view", path: "scratch/apps/mini/app.yaml" });
    assert.match(viewed, /title: New app/);
    const listed = await run("str_replace_based_edit_tool", { command: "view", path: "scratch/apps/mini" });
    assert.match(listed, /app\.yaml/);
    assert.match(await run("str_replace_based_edit_tool", { command: "view", path: "../../outside" }), /escapes the working directory/);
    const edited = await run("str_replace_based_edit_tool", { command: "str_replace", path: "scratch/apps/mini/app.yaml", old_str: "title: New app", new_str: "title: Mini" });
    assert.match(edited, /exactly one location/);
    const built = await run("app_build", { path: "scratch/apps/mini" });
    assert.equal(built.ok, true, JSON.stringify(built.errors));
    const published = await run("app_publish", { name: "mini", path: "scratch/apps/mini" });
    assert.deepEqual([published.ok, published.version], [true, "v1"]);
    assert.equal(((await run("app_get", { name: "mini" })) as { title?: string; manifest: { title: string } }).manifest.title, "Mini");
    // Without a shell there is no editor either; the app tools stay.
    const bare = buildTools({ workspace, registry, store, getRegistry: async () => registry, services: strut.services });
    assert.ok(bare["app_init"] && !bare["str_replace_based_edit_tool"] && !bare["bash"]);
  });

  it("the stateless door answers a bare request", async () => {
    // sanity for the helper: a bad method is an error, not a hang
    const res = await strut.app.request("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...auth }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "nope/x", params: {} }) });
    assert.ok([200, 400, 404].includes(res.status));
    await sleep(0);
  });
});

describe("knowledgeAdminPage — the one page that writes any domain node", () => {
  it("is strut/knowledge as a first-party page shown to an admin, and nothing else", () => {
    const app = (name: string, firstParty: boolean, admin: boolean) => ({ name, version: "v1", ...(firstParty ? { firstParty: true as const } : {}), ...(admin ? { admin: true as const } : {}) });
    assert.equal(knowledgeAdminPage(app("strut/knowledge", true, true)), true);
    assert.equal(knowledgeAdminPage(app("strut/knowledge", true, false)), false, "a member's page");
    assert.equal(knowledgeAdminPage(app("strut/knowledge", false, true)), false, "not first-party (no person on the call)");
    assert.equal(knowledgeAdminPage(app("strut/jamie", true, true)), false, "another app");
    assert.equal(knowledgeAdminPage(undefined), false);
  });
});
