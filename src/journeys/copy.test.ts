/**
 * A journey's copy of a server like a live box: every run must have someone
 * to bill (STRUT_MOTHERSHIP_REQUIRED, which the copy reads from the server's
 * own process), the app's task type is a KEPT standing one paid per page,
 * and its workflow calls a model with the built-in `agent` step — whose
 * text, on Linux, names a folder that exists (`/run`). Each of these once
 * stopped a journey before it played (2026-12-05, the Dissertation
 * Scanner on the stakwork box). No browser: the copy is opened and asked
 * directly, as `app/journey` does before it plays.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { startLocal } from "../shell.js";
import { createStrut, type Strut } from "../createStrut.js";
import { WorkspaceManager, type WorkspaceStore } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { installWorkersPackage, PACKAGE_WORKERS_APP } from "../test-util/workers-package.js";
import { appIdentity, inProcessRequest } from "../auth.js";
import { STEP_RUN_TOOL } from "../apps/tools.js";
import { openCopy, type JourneySource } from "./copy.js";
import { parseJourney } from "./journey.js";
import { Recorder } from "./recorded.js";

const SCAN = `name: scan
steps:
  - id: scan
    type: human
    config:
      task: scan
  - id: read
    type: agent
    config:
      prompt: "Read the title page"
`;

/** The workspace as the box's reads it: a built-in step's text names a
 *  folder that exists on the machine, as `agent`'s names `/run` on Linux. */
function builtInsNameAFolder(ws: WorkspaceStore, folder: string): WorkspaceStore {
  return new Proxy(ws, {
    get(target, key) {
      if (key === "getStepSource") {
        return async (type: string) => {
          const src = await target.getStepSource(type);
          return src && src.origin !== "custom" ? { ...src, code: `${src.code}\n// POST …${folder} { mcp }\n` } : src;
        };
      }
      const v = Reflect.get(target, key, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

describe("a journey's copy of a server that bills every run", () => {
  let root: string;
  let strut: Strut;
  let kit: Awaited<ReturnType<typeof kitForTests>>;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await strut.app.fetch(
      inProcessRequest(new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), "admin"),
    );
    const text = await res.text();
    assert.ok(res.ok, `${method} ${path}: ${res.status} ${text}`);
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  };

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-journey-copy-"));
    kit = await kitForTests();
    strut = await createStrut({
      workspace: new WorkspaceManager(join(root, "ws")),
      dataDir: join(root, "data"),
      store: new MemoryRunStore(),
      kit,
      serveUi: false,
      enableChat: false,
      scheduler: false,
      autoResume: false,
      stt: false,
      job: false,
      orchestrator: false,
      builder: false,
      jamie: false,
      knowledge: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
    });
    // The person who built it owns it on the server.
    await strut.workspace.publishWorkflowByContent("scan", SCAN, undefined, undefined, undefined, { actor: "evan" });
    await strut.workspace.setWorkflowOwner("scan", "evan");
    const dir = join(root, "src", "scan-app");
    const files = { "app.yaml": "title: Scan\nicon: book\ngrants:\n  workflows: [scan]\n  steps: []\n", "src/App.tsx": "export default function App() { return <main>Scan</main>; }\n" };
    for (const [rel, body] of Object.entries(files)) {
      await mkdir(join(dir, dirname(rel)), { recursive: true });
      await writeFile(join(dir, rel), body);
    }
    const r = await strut.apps.publish(dir, "scan-app", { surface: "person" });
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    // A journey's own workflow, standing in for one the server has.
    await mkdir(join(root, "fixtures"), { recursive: true });
    await writeFile(join(root, "fixtures", "read.yaml"), 'name: read-title\nsteps:\n  - id: read\n    type: agent\n    config:\n      prompt: "Read the title page"\n');
  });
  after(async () => {
    await strut?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  it("opens with its workflows published by the copy's admin, and strut's own steps not read by the live-data guard; kinds of work with no package to take them are refused", async () => {
    const source: JourneySource = {
      workspace: builtInsNameAFolder(strut.workspace, root),
      apps: strut.apps,
      registry: () => strut.getRegistry(),
      request: async (path, init = {}) => strut.app.fetch(inProcessRequest(new Request(`http://localhost${path}`, init), "admin")),
      kit,
    };
    process.env["STRUT_MOTHERSHIP_REQUIRED"] = "1";
    try {
      const copy = await openCopy(source, {
        journey: parseJourney("claim: A scan is kept\nseed:\n  workflows: { read-title: read.yaml }\nsteps:\n  - open: scan-app\n", "kept"),
        apps: [{ name: "scan-app" }],
        fixtures: join(root, "fixtures"),
        recorder: await Recorder.open(join(root, "rec", "kept.json"), "free"),
      });
      try {
        const flow = (await (await copy.request("/workflows/scan")).json()) as { active: string; versions: Record<string, { actor?: string }> };
        assert.equal(flow.versions[flow.active]?.actor, "journey-admin", "published by the copy's admin, who it bills");
        const own = (await (await copy.request("/workflows/read-title")).json()) as { active: string; versions: Record<string, { actor?: string }> };
        assert.equal(own.versions[own.active]?.actor, "journey-admin", "the journey's own workflows too");
      } finally {
        await copy.close();
      }
      // Kinds of work are a package's: with none that answers `human` in reach, the journey does not open.
      await assert.rejects(
        async () =>
          openCopy(source, {
            journey: parseJourney("claim: A scan is kept\nseed:\n  task_types: [scan]\nsteps:\n  - open: scan-app\n", "no-package"),
            apps: [{ name: "scan-app" }],
            fixtures: join(root, "fixtures"),
            recorder: await Recorder.open(join(root, "rec", "no-package.json"), "free"),
          }),
        /seed\.task_types names kinds of work, and nothing this journey opens reaches a package that answers the human step/,
      );
    } finally {
      delete process.env["STRUT_MOTHERSHIP_REQUIRED"];
    }
  });

  it("in container mode: made in the folder the server's launcher mounts, its programs in sandboxes from the server's rule, asked for by the copy's name", async () => {
    const asked: string[] = [];
    const source: JourneySource = {
      workspace: strut.workspace,
      apps: strut.apps,
      registry: () => strut.getRegistry(),
      request: async (path, init = {}) => strut.app.fetch(inProcessRequest(new Request(`http://localhost${path}`, init), "admin")),
      kit,
      copies: {
        dir: join(root, "journeys"),
        sandboxFor: (copy) => {
          const folder = (run: string) => join(root, "journeys", copy, "data", "artifacts", run);
          return ({ run }) => ({ start: (p) => (asked.push(copy), startLocal(p)), folders: [folder(run)], sockets: folder(run), remove: async () => {} });
        },
      },
    };
    const copy = await openCopy(source, {
      journey: parseJourney("claim: A scan is kept\nsteps:\n  - open: scan-app\n", "in-a-sandbox"),
      apps: [{ name: "scan-app" }],
      fixtures: join(root, "fixtures"),
      recorder: await Recorder.open(join(root, "rec", "in-a-sandbox.json"), "free"),
    });
    const name = basename(dirname(copy.dataDir));
    try {
      assert.equal(copy.dataDir, join(root, "journeys", name, "data"));
      const out = (await copy.check({ step: "exec", config: { cmd: "pwd" } })) as { stdout: string };
      assert.match(out.stdout, new RegExp(`/journeys/${name}/data/artifacts/`));
      assert.deepEqual(asked, [name]);
    } finally {
      await copy.close();
    }
    assert.deepEqual(await readdir(join(root, "journeys")), [], "gone with the journey");
  });

  it("preserves a package admin app's upstream provenance so admin calls reach the staff door while non-admins are denied", async () => {
    await installWorkersPackage((path, init) => strut.app.fetch(inProcessRequest(new Request(`http://localhost${path}`, init), "admin")));
    const source: JourneySource = {
      workspace: strut.workspace,
      apps: strut.apps,
      registry: () => strut.getRegistry(),
      request: async (path, init = {}) => strut.app.fetch(inProcessRequest(new Request(`http://localhost${path}`, init), "admin")),
      kit,
    };
    const copy = await openCopy(source, {
      journey: parseJourney(
        `claim: An admin reads the payouts in the Workers app\nas: admin\nsteps:\n  - open: ${PACKAGE_WORKERS_APP}\n`,
        "staff-admin",
      ),
      apps: [{ name: PACKAGE_WORKERS_APP }],
      fixtures: join(root, "fixtures"),
      recorder: await Recorder.open(join(root, "rec", "staff-admin.json"), "free"),
    });
    try {
      // Provenance survives into the throwaway copy: upstream.package is kept and GET /apps marks it as the Workers app.
      const detail = (await (await copy.request(`/apps/${encodeURIComponent(PACKAGE_WORKERS_APP)}`)).json()) as {
        upstream?: { package?: string };
      };
      assert.equal(detail.upstream?.package, "acme/staff");
      const listed = (await (await copy.request("/apps")).json()) as { apps: Array<{ name: string; workers?: true }> };
      assert.ok(listed.apps.some((a) => a.name === PACKAGE_WORKERS_APP && a.workers === true), JSON.stringify(listed));

      const callStep = async (actor: string, type: string, config: Record<string, unknown> = {}) => {
        const req = new Request("http://journey.local/mcp", {
          method: "POST",
          headers: { "x-strut-ui": "1", "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: STEP_RUN_TOOL, arguments: { type, config, app: appIdentity(PACKAGE_WORKERS_APP, "v1") } },
          }),
        });
        const res = await copy.fetch(req, actor);
        const text = await res.text();
        assert.equal(res.status, 200, text);
        const line = text.split("\n").find((l) => l.startsWith("data: "));
        const msg = JSON.parse(line ? line.slice(6) : text) as { result?: { isError?: boolean; content: Array<{ text: string }> } };
        assert.ok(msg.result, text);
        const value = JSON.parse(msg.result.content[0]!.text) as Record<string, unknown>;
        return { isError: !!msg.result.isError, value };
      };

      // As admin: packageAdminOf attaches packageAdminServices, so staff/payouts succeeds.
      const asAdmin = await callStep(copy.persona("admin")!.actor, "staff/payouts");
      assert.equal(asAdmin.isError, false, JSON.stringify(asAdmin.value));
      assert.deepEqual(asAdmin.value["payouts"], [], JSON.stringify(asAdmin.value));

      // As a non-admin persona: denied both the app's files and staff/* via step_run.
      const worker = copy.persona("worker")!.actor;
      const filesRes = await copy.fetch(new Request(`http://journey.local/apps/${encodeURIComponent(PACKAGE_WORKERS_APP)}/v1/files`, { headers: { "x-strut-ui": "1" } }), worker);
      assert.equal(filesRes.status, 403);
      const asWorker = await callStep(worker, "staff/payouts");
      assert.equal(asWorker.isError, true, JSON.stringify(asWorker.value));
      assert.match(JSON.stringify(asWorker.value), /admin's app/);
    } finally {
      await copy.close();
    }
  });

  it("copies imported custom kit apps transitively in dependency order before building the target app", async () => {
    const writeAndPublish = async (name: string, files: Record<string, string>) => {
      const dir = join(root, "src", name);
      for (const [rel, body] of Object.entries(files)) {
        await mkdir(join(dir, dirname(rel)), { recursive: true });
        await writeFile(join(dir, rel), body);
      }
      const r = await strut.apps.publish(dir, name, { surface: "person" });
      assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    };

    await writeAndPublish("base-kit", {
      "app.yaml": "title: Base Kit\n",
      "src/index.ts": 'export const BADGE = "from-base-kit";\n',
      "src/App.tsx": 'import { BADGE } from "./index";\nexport default function App() { return <main>{BADGE}</main>; }\n',
    });
    await writeAndPublish("scan-tutorial", {
      "app.yaml": "title: Scan Tutorial\n",
      "src/index.tsx": 'import { BADGE } from "base-kit";\nexport function ScanTutorial() { return <div>Tutorial: {BADGE}</div>; }\n',
      "src/App.tsx": 'import { ScanTutorial } from "./index";\nexport default function App() { return <main><ScanTutorial /></main>; }\n',
    });
    await writeAndPublish("scanner-consumer", {
      "app.yaml": "title: Scanner Consumer\n",
      "src/App.tsx": 'import { ScanTutorial } from "scan-tutorial";\nexport default function App() { return <main><ScanTutorial /></main>; }\n',
    });

    const source: JourneySource = {
      workspace: strut.workspace,
      apps: strut.apps,
      registry: () => strut.getRegistry(),
      request: async (path, init = {}) => strut.app.fetch(inProcessRequest(new Request(`http://localhost${path}`, init), "admin")),
      kit,
    };

    // 1. Published app importing a kit chain, without listing any kit in the journey's `apps:`.
    const implicitCopy = await openCopy(source, {
      journey: parseJourney("claim: Consumer renders tutorial\nsteps:\n  - open: scanner-consumer\n", "implicit-kit"),
      apps: [{ name: "scanner-consumer" }],
      fixtures: join(root, "fixtures"),
      recorder: await Recorder.open(join(root, "rec", "implicit-kit.json"), "free"),
    });
    try {
      const listed = (await (await implicitCopy.request("/apps")).json()) as { apps: Array<{ name: string }> };
      const names = listed.apps.map((a) => a.name);
      assert.ok(names.includes("base-kit"), JSON.stringify(names));
      assert.ok(names.includes("scan-tutorial"), JSON.stringify(names));
      assert.ok(names.includes("scanner-consumer"), JSON.stringify(names));
    } finally {
      await implicitCopy.close();
    }

    // 2. Journey explicitly declares `apps: [scan-tutorial]`, with consumer listed first (as `runJourneys` does).
    const explicitCopy = await openCopy(source, {
      journey: parseJourney("claim: Tutorial journey runs\napps: [scan-tutorial]\nsteps:\n  - open: scanner-consumer\n", "explicit-kit"),
      apps: [{ name: "scanner-consumer" }, { name: "scan-tutorial" }],
      fixtures: join(root, "fixtures"),
      recorder: await Recorder.open(join(root, "rec", "explicit-kit.json"), "free"),
    });
    try {
      const listed = (await (await explicitCopy.request("/apps")).json()) as { apps: Array<{ name: string }> };
      const names = listed.apps.map((a) => a.name);
      assert.ok(names.includes("base-kit"), JSON.stringify(names));
      assert.ok(names.includes("scan-tutorial"), JSON.stringify(names));
      assert.ok(names.includes("scanner-consumer"), JSON.stringify(names));
    } finally {
      await explicitCopy.close();
    }

    // 3. Unbuilt local app directory importing `scan-tutorial` (no dist/build.json yet).
    const localDir = join(root, "src", "unbuilt-consumer");
    await mkdir(join(localDir, "src"), { recursive: true });
    await writeFile(join(localDir, "app.yaml"), "title: Unbuilt Consumer\n");
    await writeFile(
      join(localDir, "src", "App.tsx"),
      'import { ScanTutorial } from "scan-tutorial";\nexport default function App() { return <main><ScanTutorial /></main>; }\n',
    );
    const localCopy = await openCopy(source, {
      journey: parseJourney("claim: Unbuilt consumer builds in copy\nsteps:\n  - open: unbuilt-consumer\n", "unbuilt-kit"),
      apps: [{ name: "unbuilt-consumer", dir: localDir }],
      fixtures: join(root, "fixtures"),
      recorder: await Recorder.open(join(root, "rec", "unbuilt-kit.json"), "free"),
    });
    try {
      const listed = (await (await localCopy.request("/apps")).json()) as { apps: Array<{ name: string }> };
      const names = listed.apps.map((a) => a.name);
      assert.ok(names.includes("base-kit"), JSON.stringify(names));
      assert.ok(names.includes("scan-tutorial"), JSON.stringify(names));
      assert.ok(names.includes("unbuilt-consumer"), JSON.stringify(names));
    } finally {
      await localCopy.close();
    }
  });
});
