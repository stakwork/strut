/**
 * A replay of a past job (`RunTrial.cut`, src/job-case.ts) and what an app's
 * use is counted from (src/usage.ts, src/apps/monitor.ts): it reads the app as
 * any run does, and adds nothing to its day, by any way a run reaches an app.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appIdentity } from "./auth.js";
import { STEP_RUN_TOOL } from "./apps/tools.js";
import { BrowserService, type StrutFetch } from "./browser/service.js";
import { flow, step } from "./core.js";
import { createStrut, type Strut } from "./createStrut.js";
import { GraphWorkspaceStore } from "./graph/workspace-store.js";
import { testBackends } from "./graph/test-util.js";
import type { GraphBackend } from "./graph/backend.js";
import { FileRunStore } from "./store.js";
import { kitForTests } from "./test-util/app-kit.js";
import { createUsagePass, type UsagePass } from "./usage.js";
import { z } from "zod";

type LookInput = Parameters<BrowserService["lookAtApp"]>[1];
/** Makes the requests a page does, as `openApp` hands them to strut: its
 *  document, a read, and a workflow it starts. */
class PageStandIn extends BrowserService {
  override async lookAtApp(_run: string, input: LookInput): ReturnType<BrowserService["lookAtApp"]> {
    const strut = (this as unknown as { strut: StrutFetch }).strut;
    const ask = (path: string, init?: RequestInit) => strut(new Request(`http://strut.invalid${path}`, init), input.actor, input.admin, input.replay);
    const opened = await ask(`/apps/${input.name}/${input.version}/files/dist/index.html`);
    const said: string[] = [];
    for (const [type, config] of [["run/list", { workflow: "greet" }], ["run/launch", { workflow: "greet", input: {} }]]) {
      const res = await ask("/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-strut-ui": "1" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type, config, app: appIdentity(input.name, input.version) } } }),
      });
      const text = await res.text();
      said.push(text.includes('"isError":true') ? text : "ok");
    }
    return { dir: "/tmp", path: "001.png", rendered: opened.status === 200, text: said.join(), errors: [], small: Buffer.from("") } as never;
  }
}

const tb = testBackends()[0]!;

describe("an app's use and a replay of a past job", { skip: tb.skip }, () => {
  const savedKey = process.env["STRUT_API_KEY"];
  let root: string;
  let graph: GraphBackend;
  let strut: Strut;
  let store: FileRunStore;
  let pass: UsagePass;

  before(async () => {
    process.env["STRUT_API_KEY"] = "deploy-key";
    root = await mkdtemp(join(tmpdir(), "strut-usage-replay-"));
    graph = await tb.open();
    store = new FileRunStore(join(root, "data"));
    strut = await createStrut({
      workspace: new GraphWorkspaceStore(graph, { materializeDir: join(root, "steps") }),
      dataDir: join(root, "data"),
      store,
      graph,
      kit: await kitForTests(),
      services: { browser: new PageStandIn() },
      enableMcp: true,
      scheduler: false, enableChat: false, job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false, views: false, jamie: false, knowledge: false, concepts: false,
    });
    await strut.workspace.publishWorkflowByContent("greet", "name: greet\nsteps:\n  - id: hi\n    type: log\n    config:\n      message: hi\n");
    const src = join(root, "src", "shop");
    for (const [rel, text] of Object.entries({
      "app.yaml": "title: Shop\ngrants:\n  workflows: [greet]\n",
      "src/App.tsx": "export default function App() { return <p>shop</p>; }\n",
    })) {
      await mkdir(join(src, dirname(rel)), { recursive: true });
      await writeFile(join(src, rel), text, "utf8");
    }
    const made = await strut.apps.publish(src, "shop", { surface: "person" });
    assert.ok(made.ok, made.ok ? "" : made.errors.join("\n"));
    pass = createUsagePass({ backend: graph, workspace: strut.workspace, store, monitor: strut.appMonitor, isTestPerson: () => false });
  });
  after(async () => {
    await strut?.close();
    if (graph) await tb.close(graph);
    await rm(root, { recursive: true, force: true });
    if (savedKey === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = savedKey;
  });

  /** Everything the app's use is told by: its files, its lines and the workflow's, its sentence. */
  async function told() {
    // The runs a look or a launch started end on their own, and their nodes come after them.
    for (let i = 0; i < 200; i++) {
      const ids = await store.listRuns("greet");
      const ended = await Promise.all(ids.map((id) => store.getRunSummary("greet", id)));
      const [row] = await graph.query(`MATCH ${graph.dialect.node("r", "StrutRun", { workflow_name: "$w" })} WHERE r.finished_at IS NOT NULL RETURN count(r) AS n`, { w: "greet" });
      if (ended.every(Boolean) && Number(row!["n"]) === ids.length) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await pass.run();
    const kept = join(root, "data", "apps", "shop", ".usage");
    const files = await readdir(kept).catch(() => [] as string[]);
    const d = graph.dialect;
    const lines = await graph.query(`MATCH ${d.node("u", "Usage")} WHERE ${d.live("u")} RETURN u.usage_subject AS subject, u.call_count AS calls, u.run_count AS runs, u.open_count AS opens ORDER BY subject`);
    return {
      files: (await Promise.all(files.map((f) => readFile(join(kept, f), "utf8")))).join(""),
      lines: lines.map((l) => [l["subject"], Number(l["calls"]), Number(l["runs"]), Number(l["opens"] ?? 0)]),
      sentence: (await strut.workspace.getApp("shop"))!.usageWeek,
    };
  }

  it("a replay reads the app and what is said of its use, and adds nothing to it: by a look, a launch or a workflow it runs", async () => {
    // A member opened it, so there is a day to leave alone.
    strut.appMonitor.opened({ app: "shop", from: "member", viewer: "ann" });
    const was = await told();
    const said = "1 person opened it or did something in it on 1 of the last 7 days";
    assert.deepEqual([was.lines, was.sentence], [[["app:shop", 0, 0, 1]], said]);

    const work = flow("work", {
      input: z.any(),
      steps: [
        step("get", "app/get", { name: "shop" }),
        step("list", "app/list", {}),
        step("look", "app/look", { name: "shop" }),
        step("launch", "run/launch", { workflow: "greet", input: {} }),
        step("ran", "meta/run-workflow", { name: "greet", input: {} }),
      ],
    });
    const go = async (trial?: object) => {
      const r = await strut.run(work, {}, { actor: "ann", job: "trial-b1-aa", ...(trial ? { trial: trial as never } : {}) });
      assert.equal(r.status, "success", JSON.stringify(r.error));
      const ends = (await store.getRunEvents("work", r.runId)).filter((e) => e.type === "step.end");
      return Object.fromEntries(ends.map((e) => [e.path.split("/").at(-1), e["output"]])) as unknown as { get: { name: string; usageWeek?: string; usage?: unknown }; list: Array<{ name: string; usageWeek?: string }>; look: { rendered: boolean; text: string } };
    };

    const replay = await go({ case: "c1", claims: [], cut: "2026-01-01T00:00:00.000Z" });
    assert.deepEqual([replay.get.usageWeek, !!replay.get.usage], [said, true], "app/get answers");
    assert.equal(JSON.stringify(replay.list).includes(said), true, "app/list answers");
    assert.deepEqual([replay.look.rendered, replay.look.text], [true, "ok,ok"], "the page drew, and its calls went");
    assert.equal((await store.listRuns("greet")).length, 3, "the look's, the launch's and the workflow it ran");
    assert.deepEqual(await told(), was);

    // The same work live is counted, so the reads above look in the right places.
    await go();
    const live = await told();
    assert.ok(live.files.startsWith(was.files) && live.files.slice(was.files.length).includes('"use":false'), live.files);
    assert.ok(live.lines.some(([subject, , runs]) => subject === "workflow:greet" && Number(runs) >= 1), JSON.stringify(live.lines));
    assert.equal(live.sentence, said, "nobody's use is no person's");
  });
});
