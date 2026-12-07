/**
 * "Run the tests" without a browser (plans/journey-claims.md): the seeded
 * `journeys` workflow asks the journeys capability to play and record the
 * apps' journeys as their claims (src/graph/journey-claims.test.ts plays
 * them on a graph), and app/build's checks of journey files. The real
 * browser runs are tasks-journeys.live.test.ts.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import type { JourneysCapability, JourneysVerified } from "./runner.js";
import { parseJourney, withSelf } from "./journey.js";

describe("the journeys workflow", () => {
  let root: string;
  let ws: WorkspaceManager;
  let strut: Strut;
  const asked: unknown[] = [];
  const verified: JourneysVerified = {
    mode: "full",
    recorded: true,
    passed: 1,
    failed: 1,
    notPlayed: 0,
    cost: 0.02,
    apps: [
      {
        app: "shop",
        version: "v3",
        journeys: [
          { journey: "buy", claim: "A shopper can buy", status: "supported", verdict: "Every step held.", played: true },
          { journey: "refund", claim: "A shopper can get a refund", status: "refuted", verdict: "Stopped at step 2 (tap): expected a button named Pay; saw shop: Checkout.", played: true },
        ],
      },
    ],
  };
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-journeys-workflow-"));
    const journeys = {
      async verify(q) {
        asked.push(q);
        return { ...verified, mode: q.mode };
      },
    } as Partial<JourneysCapability> as JourneysCapability;
    ws = new WorkspaceManager(join(root, "ws"));
    strut = await createStrut({
      workspace: ws,
      dataDir: join(root, "data"),
      store: new MemoryRunStore(),
      services: { journeys },
      kit: await kitForTests(),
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
  });
  after(async () => {
    await strut?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  it("is seeded; with no apps it asks for every app with journeys in full mode, and answers each journey's claim", async () => {
    asked.length = 0;
    const r = await strut.run("journeys", {});
    assert.equal(r.status, "success", JSON.stringify(r.error));
    assert.deepEqual(asked, [{ mode: "full" }]);
    assert.deepEqual(r.output, verified);
  });

  it("narrows to the apps and journeys asked, in the mode asked", async () => {
    asked.length = 0;
    const r = await strut.run("journeys", { apps: ["blog"], journeys: ["read"], mode: "free" });
    assert.equal(r.status, "success", JSON.stringify(r.error));
    assert.deepEqual(asked, [{ apps: ["blog"], journeys: ["read"], mode: "free" }]);
    assert.equal((r.output as JourneysVerified).mode, "free");
  });

  it("app/build fails on a journey that does not read, a missing fixture or an unknown app, and app/build warns when an app has none", async () => {
    const make = async (name: string, files: Record<string, string>) => {
      const dir = join(root, "src", name);
      const all = { "app.yaml": "title: A\nicon: box\ngrants:\n  workflows: []\n  steps: []\n", "src/App.tsx": "export default function App() { return <main>Hi</main>; }\n", ...files };
      for (const [rel, body] of Object.entries(all)) {
        await mkdir(join(dir, dirname(rel)), { recursive: true });
        await writeFile(join(dir, rel), body);
      }
      return dir;
    };
    const bad = await make("bad", {
      "journeys/a.yaml": "claim: x\nsteps:\n  - tapp: Go\n",
      "journeys/b.yaml": "claim: y\nfakes:\n  camera: [fixtures/none.jpg]\nsteps:\n  - open: nowhere-app\n",
    });
    const built = await strut.apps.build(bad);
    assert.equal(built.ok, false);
    assert.ok(!built.ok && built.errors.some((e) => /^journeys\/a\.yaml: step 1: unknown verb "tapp"/.test(e)), JSON.stringify(built));
    assert.ok(!built.ok && built.errors.includes('journeys/b.yaml: fixture "fixtures/none.jpg" is not a file in journeys/'), JSON.stringify(built));
    assert.ok(!built.ok && built.errors.includes('journeys/b.yaml: no app "nowhere-app" on this server'), JSON.stringify(built));

    const none = await make("none", {});
    assert.deepEqual((await strut.apps.build(none)).warnings, [], "a person's build is not told");
    const asStep = await strut.apps.build(none, { expectJourneys: true });
    assert.ok(asStep.ok && asStep.warnings.some((w) => /^no journeys:/.test(w)), JSON.stringify(asStep.warnings));

    const self = await make("self", { "journeys/home.yaml": "claim: z\nsteps:\n  - open: .\n  - expect: { text: [Hi] }\n" });
    const fine = await strut.apps.build(self, { expectJourneys: true });
    assert.ok(fine.ok, JSON.stringify(fine));
    assert.deepEqual(fine.warnings, []);
  });
});

describe("a journey's own app and seeds", () => {
  it("`open: .` is the app it is kept with; a task type may be written out and workflows come from fixtures", () => {
    const j = parseJourney(
      "claim: c\nseed:\n  workflows: { w: fixtures/w.yaml }\n  task_types: [shared, { name: own, app: strut/tasks }]\nsteps:\n  - open: .\n  - expect: { app: ., text: [Hi] }\n  - open: other\n",
      "home",
    );
    assert.deepEqual(j.apps, ["other"]);
    const played = withSelf(j, "acme/shop");
    assert.deepEqual(played.steps.map((s) => s.arg), ["acme/shop", { app: "acme/shop", text: ["Hi"] }, "other"]);
  });
});
