/**
 * A journey's copy of a server whose app is built on a PACKAGE that keeps
 * its data in the graph (./copy.ts, ./package-seed.ts): the copy installs
 * the package from the server's own release, on a graph of its own (never
 * the server's), and the package sets itself up there for the journey's
 * people — what it read off the server, what the journey asked, and, for the
 * package that answers `human`, the journey's task types.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import type { GraphBackend } from "../graph/backend.js";
import { seedStrutDomain } from "../graph/schema-seed.js";
import { seedConceptSchema, testBackends } from "../graph/test-util.js";
import { GraphWorkspaceStore } from "../graph/workspace-store.js";
import { packageCache } from "../packages/cache.js";
import { listInstalledPackages } from "../packages/installed.js";
import { runSingleStep } from "../run-step.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { openCopy, sourcePackages, type JourneySource } from "./copy.js";
import { parseJourney } from "./journey.js";
import { Recorder } from "./recorded.js";

/** A package's step calls strut's own graph steps with its context. */
const CALL = `const call = async (ctx, type, cfg) => { const def = ctx.registry[type]; if (!def) throw new Error("no step " + type); return def.run(def.input.parse(cfg), ctx); };`;
const step = (type: string, input: string, body: string) =>
  `import { z, defineStep } from "strut";\n${CALL}\nexport default defineStep({ type: ${JSON.stringify(type)}, input: ${input}, output: z.any(), async run(cfg, ctx) {${body}} });\n`;
const notes = `const notes = async (ctx) => (await call(ctx, "graph/find", { node_type: "JourneyNote", limit: 100 })).nodes.map((n) => n.properties);`;

/** Notes, kept in the package's own graph domain; it answers `human` (asking nobody) and sets itself up for journeys. */
const NOTES: Record<string, string> = {
  "strut.yaml": [
    "package: acme/notes",
    "version: 1.0.0",
    "private:",
    "  domains: [notes]",
    "provides:",
    "  human: { ask: ask, settled: settled }",
    "  journey: { read: journey-read, seed: journey-seed }",
    "",
  ].join("\n"),
  "graph/JourneyNote.yaml": "domain: notes\nattributes: { name: string, text: ?string, for: ?string }\n",
  "steps/ask.ts": step("acme/notes/ask", "z.object({}).passthrough()", `return { status: "none" };`),
  "steps/settled.ts": step("acme/notes/settled", "z.object({ id: z.string() })", `return { settled: false };`),
  "steps/put.ts": step("acme/notes/put", "z.object({ name: z.string(), text: z.string() })", `return call(ctx, "graph/create-node", { node_type: "JourneyNote", node_data: { name: cfg.name, text: cfg.text } });`),
  "workflows/keep.yaml": "name: acme/notes/keep\ninput:\n  name: { type: string }\nsteps:\n  - id: put\n    type: acme/notes/put\n    config: { name: \"{{ input.name }}\", text: kept }\n",
  "steps/list.ts": step("acme/notes/list", "z.object({})", `${notes}\nreturn { notes: (await notes(ctx)).map((n) => n.name).sort() };`),
  // The server's notes the journey names, and the workflow that writes them.
  "steps/journey-read.ts": step(
    "acme/notes/journey-read",
    "z.object({ ask: z.object({ names: z.array(z.string()).optional() }).passthrough(), task_types: z.array(z.unknown()).optional() })",
    `${notes}\nconst names = cfg.ask.names ?? [];\nreturn { data: { notes: (await notes(ctx)).filter((n) => names.includes(n.name)).map((n) => ({ name: n.name, text: n.text })), taskTypes: cfg.task_types ?? [] }, workflows: ["note-flow"] };`,
  ),
  // The notes read off the server, the task types, and one note for each person invited.
  "steps/journey-seed.ts": step(
    "acme/notes/journey-seed",
    "z.object({ ask: z.object({}).passthrough(), task_types: z.array(z.unknown()).optional(), data: z.any().optional(), people: z.record(z.string(), z.object({ actor: z.string(), invited: z.boolean() })) })",
    [
      `for (const n of cfg.data?.notes ?? []) await call(ctx, "graph/create-node", { node_type: "JourneyNote", node_data: n });`,
      `await call(ctx, "graph/create-node", { node_type: "JourneyNote", node_data: { name: "types:" + (cfg.task_types ?? []).join(",") } });`,
      `for (const p of Object.values(cfg.people)) if (p.invited) await call(ctx, "graph/create-node", { node_type: "JourneyNote", node_data: { name: "for:" + p.actor, for: p.actor } });`,
      // A run its setup needs going: strut starts it.
      `return { start: ["note-flow"] };`,
    ].join("\n"),
  ),
};

async function writeTree(dir: string, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}

for (const tb of testBackends()) {
  describe(`a journey's copy of a server whose app is built on a package (${tb.name})`, { skip: tb.skip }, () => {
    let graph: GraphBackend;
    let root = "";
    let strut: Strut;
    let kit: Awaited<ReturnType<typeof kitForTests>>;
    let source: JourneySource;
    const run = async (type: string, config: Record<string, unknown>, pkg?: string) => {
      const r = await runSingleStep(type, strut.getRegistry(), strut.services, { config, literalConfig: true, ...(pkg ? { package: pkg } : {}) });
      assert.equal(r.status, "success", r.error?.message);
      return r.output as Record<string, unknown>;
    };
    const journey = (seed: string) =>
      parseJourney(`claim: A worker reads their notes\nas: worker\nseed:\n${seed}apps: []\nsteps:\n  - open: .\n`, "notes");

    before(async () => {
      graph = await tb.open();
      await tb.wipe(graph);
      if (graph.kind === "neo4j") await seedStrutDomain(graph);
      await seedConceptSchema(graph);
      graph.schemas.invalidate();
      root = await mkdtemp(join(tmpdir(), "strut-journey-packages-"));
      kit = await kitForTests();
      strut = await createStrut({
        workspace: new GraphWorkspaceStore(graph, { materializeDir: join(root, "steps"), appsDir: join(root, "apps") }),
        dataDir: root,
        store: new MemoryRunStore(),
        kit,
        serveUi: false,
        scheduler: false,
        enableChat: false,
        systemWorkflows: false,
        browserWorkflows: false,
        privacyWorkflows: false,
        mediaWorkflows: false,
        job: false,
        orchestrator: false,
        builder: false,
        jamie: false,
        knowledge: false,
        views: false,
        concepts: false,
        stt: false,
      });
      const res = await strut.app.request("/packages/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ref: `file:${await writeTree(join(root, "src", "notes"), NOTES)}` }) });
      assert.equal(res.status, 201, await res.text());
      // The server's own notes, and the workflow its setup runs.
      await run("acme/notes/put", { name: "hello", text: "Hello from the server" }, "acme/notes");
      await run("acme/notes/put", { name: "private", text: "Not for the journey" }, "acme/notes");
      await strut.workspace.publishWorkflowByContent("note-flow", "name: note-flow\nsteps:\n  - id: say\n    type: log\n    config: { message: hi }\n");
      // An app whose page calls the package's step.
      const app = await writeTree(join(root, "src", "notes-app"), {
        "app.yaml": "title: Notes\nicon: book\ngrants:\n  workflows: []\n  steps: [acme/notes/list]\n",
        "src/App.tsx": "export default function App() { return <main>Notes</main>; }\n",
      });
      const published = await strut.apps.publish(app, "notes-app", { surface: "person" });
      assert.ok(published.ok, published.ok ? "" : published.errors.join("\n"));
      const cache = packageCache(root);
      source = {
        workspace: strut.workspace,
        apps: strut.apps,
        registry: () => strut.getRegistry(),
        request: async (path, init = {}) => strut.app.request(path, init),
        kit,
        // As createStrut hands them to its journeys.
        packages: async () => sourcePackages(await listInstalledPackages({ workspace: strut.workspace, cache, graph }), (d) => cache.dirOf(d)),
        runPackageStep: async (type, pkg, config) => run(type, config, pkg),
      };
    });
    after(async () => {
      await strut?.close?.().catch(() => {});
      await tb.close(graph);
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });

    it("installs the package on a graph of its own, and the package sets itself up there for the journey's people", async () => {
      const copy = await openCopy(source, {
        journey: journey("  task_types: [scan]\n  packages:\n    acme/notes: { names: [hello] }\n"),
        apps: [{ name: "notes-app" }],
        fixtures: join(root, "fixtures"),
        recorder: await Recorder.open(join(root, "rec", "notes.json"), "free"),
      });
      try {
        const { packages } = (await (await copy.request("/packages")).json()) as { packages: Array<{ package: string }> };
        assert.ok(packages.some((p) => p.package === "acme/notes"), JSON.stringify(packages));
        // What it read off the server and the journey asked for; the task types (it answers `human`);
        // a note for each invited person, none for the others.
        const listed = (await copy.check({ step: "acme/notes/list" })) as { notes: string[] };
        assert.deepEqual(listed.notes, ["for:journey-new-worker", "for:journey-worker", "hello", "types:scan"]);
        // The workflow its setup runs, at the server's version, started once by strut and ended before the journey opens.
        assert.equal((await copy.request("/workflows/note-flow")).status, 200);
        const runs = (await (await copy.request("/workflows/note-flow/runs")).json()) as { runs?: Array<{ status: string }> } | Array<{ status: string }>;
        assert.deepEqual((Array.isArray(runs) ? runs : (runs.runs ?? [])).map((r) => r.status), ["success"]);
      } finally {
        await copy.close();
      }
      // The server's graph is not the copy's: nothing the setup wrote is here.
      assert.deepEqual(((await run("acme/notes/list", {}, "acme/notes")) as { notes: string[] }).notes, ["hello", "private"]);
    });

    it("has a graph of its own for an app that declares graph types itself, with no package's", async () => {
      const own = await writeTree(join(root, "src", "tally-app"), {
        "app.yaml": "title: Tally\nicon: book\ngrants:\n  steps: [graph/create-node, graph/find]\ndata:\n  graph:\n    types:\n      TallyMark: { name: string, points: number }\n",
        "src/App.tsx": "export default function App() { return <main>Tally</main>; }\n",
      });
      const published = await strut.apps.publish(own, "tally-app", { surface: "person" });
      assert.ok(published.ok, published.ok ? "" : published.errors.join("\n"));
      const copy = await openCopy(source, {
        journey: parseJourney("claim: A tally shows\nsteps:\n  - open: .\n", "tally"),
        apps: [{ name: "tally-app" }],
        fixtures: join(root, "fixtures"),
        recorder: await Recorder.open(join(root, "rec", "tally.json"), "free"),
      });
      try {
        assert.equal((await copy.request("/apps/tally-app")).status, 200, "the app built there");
        await copy.check({ step: "graph/create-node", config: { node_type: "TallyMark", node_data: { name: "first", points: 3 } } });
        const found = (await copy.check({ step: "graph/find", config: { node_type: "TallyMark" } })) as { nodes: unknown[] };
        assert.equal(found.nodes.length, 1, "its type is in the copy's own graph");
      } finally {
        await copy.close();
      }
    });

    it("carries a workflow a check runs that no app grants and no package holds, and leaves out one the server lacks", async () => {
      await strut.workspace.publishWorkflowByContent("tally-log", "name: tally-log\nsteps:\n  - id: out\n    type: pack\n    config: { logged: true }\n");
      const copy = await openCopy(source, {
        journey: parseJourney("claim: A tally is logged\nsteps:\n  - check: { workflow: tally-log, expect: {} }\n  - check: { workflow: never-made, expect: {} }\n  - open: .\n", "logged"),
        apps: [{ name: "notes-app" }],
        fixtures: join(root, "fixtures"),
        recorder: await Recorder.open(join(root, "rec", "logged.json"), "free"),
      });
      try {
        assert.deepEqual(await copy.check({ workflow: "tally-log" }), { logged: true });
        await assert.rejects(copy.check({ workflow: "never-made" }), /never-made/);
      } finally {
        await copy.close();
      }
    });

    it("installs the package whose workflow a check runs, and publishes none of its workflows loose", async () => {
      // An app that reaches no package: only the check does.
      const plain = await writeTree(join(root, "src", "plain-app"), { "app.yaml": "title: Plain\nicon: book\n", "src/App.tsx": "export default function App() { return <main>Plain</main>; }\n" });
      const published = await strut.apps.publish(plain, "plain-app", { surface: "person" });
      assert.ok(published.ok, published.ok ? "" : published.errors.join("\n"));
      const copy = await openCopy(source, {
        journey: parseJourney("claim: A note is kept\nsteps:\n  - check: { workflow: acme/notes/keep, input: { name: from-check }, expect: {} }\n  - open: .\n", "kept"),
        apps: [{ name: "plain-app" }],
        fixtures: join(root, "fixtures"),
        recorder: await Recorder.open(join(root, "rec", "kept.json"), "free"),
      });
      try {
        const { packages } = (await (await copy.request("/packages")).json()) as { packages: Array<{ package: string }> };
        assert.ok(packages.some((p) => p.package === "acme/notes"), "the package that holds it is installed");
        await copy.check({ workflow: "acme/notes/keep", input: { name: "from-check" } });
        assert.ok(((await copy.check({ step: "acme/notes/list" })) as { notes: string[] }).notes.includes("from-check"), "and its workflow ran there");
      } finally {
        await copy.close();
      }
    });

    it("refuses a setup for a package nothing the journey opens reaches", async () => {
      await assert.rejects(
        openCopy(source, {
          journey: journey("  packages:\n    acme/other: {}\n"),
          apps: [{ name: "notes-app" }],
          fixtures: join(root, "fixtures"),
          recorder: await Recorder.open(join(root, "rec", "other.json"), "free"),
        }),
        /seed\.packages names acme\/other, which nothing this journey opens reaches \(it is not installed on this server\)/,
      );
    });
  });
}
