/**
 * The live-data guard and the data root (plans/app-journeys.md item 2,
 * "Checked by"): a fixture app whose custom step writes to a fixed path
 * outside strut is refused before it plays, naming the step and the path;
 * the same step reading the data root writes only inside the copy. No
 * browser: the copy is opened and asked directly, as `app/journey` does
 * before it plays.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { inProcessRequest } from "../auth.js";
import { absolutePaths, liveDataFindings, LiveDataError } from "./guard.js";
import { openCopy, type JourneySource } from "./copy.js";
import { parseJourney } from "./journey.js";
import { Recorder } from "./recorded.js";

describe("absolute paths in code", () => {
  it("finds a path written in code, not a URL's, a template's, a variable's or a relative one", () => {
    const text = `open("/data/ws/books.db"); fetch("https://h.io/api/x"); "{{ input.dir }}/out"; "$STRUT_DATA_ROOT/a/b"; "./rel/c"; join(ctx.dataRoot, "x")`;
    assert.deepEqual(absolutePaths(text), ["/data/ws/books.db"]);
  });
});

describe("the live-data guard", () => {
  let root: string;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-guard-"));
    await mkdir(join(root, "live", "bin"), { recursive: true });
    await writeFile(join(root, "live", "books.db"), "");
    await writeFile(join(root, "live", "bin", "scan.py"), `DB = "${root}/live/books.db"\n`);
    await writeFile(join(root, "live", "bin", "safe.py"), `import os\nDB = os.path.join(os.environ["STRUT_DATA_ROOT"], "books.db")\n`);
  });
  after(async () => rm(root, { recursive: true, force: true }));

  it("names each step and path that reaches this machine's disk — a file, a folder for a new one, a script's own — and lets code, system folders and paths that reach nothing pass", async () => {
    const findings = await liveDataFindings({
      steps: [
        { type: "book/ledger", code: `const DB = "${root}/live/books.db"; const NEW = "${root}/live/roles.json";` },
        { type: "ok/step", code: `const db = join(ctx.dataRoot, "books.db"); spawn("/usr/bin/python3"); http("/api/tasks/types"); // POST …/run { mcp }` },
      ],
      workflows: [
        {
          name: "scan",
          steps: [
            { id: "read", type: "exec", config: { cmd: "python3", args: [`${root}/live/bin/scan.py`] } },
            { id: "fine", type: "exec", config: { cmd: "python3", args: [`${root}/live/bin/safe.py`] } },
            { id: "each", type: "foreach", config: { items: [1], body: { id: "w", type: "exec", config: { cmd: "sh", cwd: `${root}/live` } } } },
          ],
        },
      ],
    });
    assert.deepEqual(findings, [
      { step: "step type book/ledger", path: `${root}/live/books.db` },
      { step: "step type book/ledger", path: `${root}/live/roles.json` },
      { step: "workflow scan, step read (exec)", path: `${root}/live/books.db`, via: `${root}/live/bin/scan.py` },
      { step: "workflow scan, step w (exec)", path: `${root}/live` },
    ]);
    assert.match(new LiveDataError(findings).message, /step type book\/ledger: .*books\.db.*data root/);
  });

  it("a file straight in a temp folder is a run's scratch and passes; a folder made inside one still counts", async () => {
    const scratch = `/tmp/strut-guard-scratch-${process.pid}.jpg`;
    const kept = await mkdtemp("/tmp/strut-guard-kept-");
    await writeFile(scratch, "");
    try {
      const findings = await liveDataFindings({
        steps: [{ type: "media/thumb", code: `writeFileSync("${scratch}", png); spawn("ffmpeg", ["-i", "/tmp/in.mp4", "/var/tmp/out.jpg"]); const DB = "${kept}/ledger.db";` }],
        workflows: [],
      });
      assert.deepEqual(findings, [{ step: "step type media/thumb", path: `${kept}/ledger.db` }]);
    } finally {
      await rm(scratch, { force: true });
      await rm(kept, { recursive: true, force: true });
    }
  });
});

describe("a journey's copy and the data root", () => {
  let root: string;
  let strut: Strut;
  let live: string;
  let kit: Awaited<ReturnType<typeof kitForTests>>;

  const step = (type: string, where: string) => `import { z, defineStep } from "strut";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
export default defineStep({ type: "${type}", input: z.object({}), output: z.any(), async run(_cfg, ctx) {
  const file = ${where};
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "row");
  return { file, root: ctx.dataRoot };
} });
`;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-guard-copy-"));
    live = join(root, "live");
    await mkdir(live, { recursive: true });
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
    await strut.workspace.publishStep("fixture/fixed", step("fixture/fixed", JSON.stringify(join(live, "books.db"))));
    await strut.workspace.publishStep("fixture/rooted", step("fixture/rooted", `join(ctx.dataRoot!, "fixture", "books.db")`));
    await strut.rebuildRegistry();
    await strut.workspace.publishWorkflowByContent("fixed-ledger", "name: fixed-ledger\nsteps:\n  - { id: save, type: fixture/fixed }\n");
    await strut.workspace.publishWorkflowByContent(
      "rooted-ledger",
      'name: rooted-ledger\nsteps:\n  - { id: save, type: fixture/rooted }\n  - id: script\n    type: exec\n    config: { cmd: sh, args: ["-c", "printf row > \\"$STRUT_DATA_ROOT/script.txt\\"; printf %s \\"$STRUT_DATA_ROOT\\""] }\n',
    );
    for (const [app, wf] of [["fixed-app", "fixed-ledger"], ["rooted-app", "rooted-ledger"]] as const) {
      const dir = join(root, "src", app);
      const files = { "app.yaml": `title: ${app}\nicon: book\ngrants:\n  workflows: [${wf}]\n  steps: []\n`, "src/App.tsx": "export default function App() { return <main>Ledger</main>; }\n" };
      for (const [rel, body] of Object.entries(files)) {
        await mkdir(join(dir, dirname(rel)), { recursive: true });
        await writeFile(join(dir, rel), body);
      }
      const r = await strut.apps.publish(dir, app, { surface: "person" });
      assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    }
  });
  after(async () => {
    await strut?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  const source = (): JourneySource => ({
    workspace: strut.workspace,
    apps: strut.apps,
    registry: () => strut.getRegistry(),
    request: async (path, init = {}) => strut.app.fetch(inProcessRequest(new Request(`http://localhost${path}`, init), "admin")),
    // The copy builds its apps with the test kit, as the server does.
    kit,
  });
  const open = async (app: string) =>
    openCopy(source(), {
      journey: parseJourney(`claim: The ledger saves a row\nsteps:\n  - open: ${app}\n`, "save"),
      apps: [{ name: app }],
      fixtures: join(root, "fixtures"),
      recorder: await Recorder.open(join(root, "rec", `${app}.json`), "free"),
    });

  it("refuses a closure whose custom step writes to a fixed path outside strut, naming the step and the path, before any copy is made", async () => {
    await assert.rejects(open("fixed-app"), (err: unknown) => {
      assert.ok(err instanceof LiveDataError, String(err));
      assert.deepEqual(err.findings, [{ step: "step type fixture/fixed", path: join(live, "books.db") }]);
      assert.match(err.message, /fixture\/fixed.*books\.db/);
      return true;
    });
    assert.equal(existsSync(join(live, "books.db")), false, "nothing ran");
  });

  it("a step and a script keeping their data under the data root write only inside the copy; on the server the root is its data folder", async () => {
    const copy = await open("rooted-app");
    try {
      const out = (await copy.check({ workflow: "rooted-ledger" })) as unknown;
      const run = await strut.run("rooted-ledger", {});
      assert.equal(run.status, "success");
      const outputs = JSON.stringify(out);
      assert.ok(outputs.includes(copy.dataDir), outputs);
      assert.equal(await readFile(join(copy.dataDir, "fixture", "books.db"), "utf8"), "row");
      assert.equal(await readFile(join(copy.dataDir, "script.txt"), "utf8"), "row");
      // The live run's root is the server's own data folder.
      assert.equal(await readFile(join(root, "data", "fixture", "books.db"), "utf8"), "row");
      assert.equal(await readFile(join(root, "data", "script.txt"), "utf8"), "row");
    } finally {
      await copy.close();
    }
  });
});
