/**
 * A journey is a claim about its app (plans/journey-claims.md), end to end
 * on a graph: an app published in a graph workspace, its journeys recorded
 * as its claims, played as their checks through the real `app/journey` step
 * (over a scripted runner — no browser), the evidence ABOUT the version it
 * played, and each claim's status on the live version.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepContext, StepRegistry } from "../core.js";
import { coreRegistry } from "../steps/registry.js";
import appJourney from "../steps/lib/app/journey.js";
import appVerify from "../steps/lib/app/verify.js";
import appClaims from "../steps/lib/app/claims.js";
import { MemoryRunStore } from "../store.js";
import { fileArtifactsCapability } from "../capabilities.js";
import { buildClaimsAuthoring, type ClaimsAuthoring } from "../claims-authoring.js";
import { createVerifier, type Verifier } from "../verify.js";
import { createJourneys, type JourneysCapability, type JourneysRun, type RunJourneysInput } from "../journeys/runner.js";
import type { JourneyResult } from "../journeys/result.js";
import { manifestSchema } from "../apps/manifest.js";
import type { AppsCapability } from "../apps/apps.js";
import type { GraphBackend } from "./backend.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { testBackends } from "./test-util.js";

const APP = manifestSchema.parse({ title: "Glimmer" });
const journeyFile = (claim: string) => `claim: ${claim}\nsteps:\n  - open: .\n  - expect: { text: [Hello] }\n`;

for (const tb of testBackends()) describe(`journey claims on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let dir: string;
  let ws: GraphWorkspaceStore;
  let claims: ClaimsAuthoring;
  let verifier: Verifier;
  let journeys: JourneysCapability;
  /** The app's live version's directory, as `apps.versionDir` hands it over. */
  let appDir: string;
  /** What the next play of each journey answers; the plays it was asked for. */
  let script: Record<string, Partial<JourneyResult>>;
  let plays: RunJourneysInput[];
  const registry: StepRegistry = { ...coreRegistry(), [appJourney.type]: appJourney, [appVerify.type]: appVerify, [appClaims.type]: appClaims } as StepRegistry;
  const step = { runId: "r-1", principal: "evan", services: {} } as unknown as StepContext<unknown>;

  const played = (journey: string, over: Partial<JourneyResult>): JourneyResult => ({
    journey,
    claim: "",
    layer: "app",
    pass: true,
    notJudged: [],
    cost: 0,
    walkthrough: `/jobs/j-1/files/walkthroughs/${journey}/walkthrough.json`,
    ...over,
  });

  /** The runner the real `app/journey` step calls: scripted, no browser. */
  const runner: Pick<JourneysCapability, "run"> = {
    async run(input): Promise<JourneysRun> {
      plays.push(input);
      const name = input.journey!;
      return { app: input.app, target: "app", results: [played(name, script[name] ?? {})] };
    },
  };

  const writeJourneys = async (files: Record<string, string>) => {
    await rm(join(appDir, "journeys"), { recursive: true, force: true });
    await mkdir(join(appDir, "journeys"), { recursive: true });
    for (const [name, text] of Object.entries(files)) await writeFile(join(appDir, "journeys", `${name}.yaml`), text);
  };

  const rows = async () => (await journeys.claims("glimmer"))!.journeys.map((r) => [r.journey, r.status] as const);

  before(async () => {
    backend = await tb.open();
    dir = await mkdtemp(join(tmpdir(), "strut-journey-claims-"));
    await tb.wipe(backend);
    const { seedStrutDomain } = await import("./schema-seed.js");
    await seedStrutDomain(backend);
    backend.schemas.invalidate();
  });
  after(async () => {
    await tb.close(backend);
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await tb.clear(backend);
    ws = new GraphWorkspaceStore(backend, { materializeDir: join(dir, "steps") });
    appDir = await mkdtemp(join(dir, "app-"));
    script = {};
    plays = [];
    const getRegistry = async () => registry;
    claims = buildClaimsAuthoring({ graph: backend, workspace: ws, getRegistry });
    const services = { dataDir: dir, artifacts: fileArtifactsCapability(join(dir, "artifacts")) } as Record<string, unknown>;
    verifier = createVerifier({ graph: backend, store: new MemoryRunStore(), workspace: ws, services: () => services, getRegistry });
    const apps = {
      list: async () => (await ws.listApps()).map((a) => ({ name: a.name })),
      versionDir: async (name: string) => {
        const rec = await ws.getApp(name);
        return rec ? { path: appDir, version: rec.version, hash: rec.hash } : null;
      },
    } as unknown as AppsCapability;
    const own = createJourneys({
      source: { workspace: ws, apps, registry: () => registry, request: async () => new Response(null, { status: 404 }) },
      browser: () => undefined,
      dataDir: dir,
      claims: () => ({
        reconcile: (a) => claims.reconcileAppClaims(a),
        verify: (app, o) => verifier.verifyApp(app, o),
        ledger: (app) => verifier.appLedger(app),
      }),
    });
    // The bag a check runs with: the capability, its plays scripted.
    journeys = { ...own, run: runner.run };
    services["journeys"] = journeys;
    await ws.publishApp("glimmer", "h1", APP, { publisher: "evan" });
  });

  it("records each journey as a claim about the app; plays them; supported and refuted on the live version, then stale on the next", async () => {
    await writeJourneys({ tabs: journeyFile("A visitor can open each tab"), signup: journeyFile("A visitor can sign up") });
    const [recorded] = await journeys.record(["glimmer"]);
    assert.deepEqual([recorded!.added, recorded!.existing, recorded!.retired, recorded!.error], [2, 0, 0, undefined]);
    assert.deepEqual(await rows(), [["signup", "unknown"], ["tabs", "unknown"]]);
    const listed = await claims.listClaims({ kind: "app", name: "glimmer" });
    assert.ok("ok" in listed);
    assert.deepEqual(
      listed.claims.map((c) => [c.text, c.speaker, c.checks.map((k) => [k.name, k.type, k.policy, k.config])]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        ["A visitor can open each tab", "evan", [["tabs", "app/journey", "manual", { app: "glimmer", journey: "tabs", version: "{{ input.version }}", mode: "{{ input.mode }}" }]]],
        ["A visitor can sign up", "evan", [["signup", "app/journey", "manual", { app: "glimmer", journey: "signup", version: "{{ input.version }}", mode: "{{ input.mode }}" }]]],
      ],
    );

    script.signup = { pass: false, failed: { step: 3, verb: "tap", expected: "Sign up", seen: "no such button" } };
    const out = await journeys.verify({ apps: ["glimmer"], mode: "free" }, step);
    assert.deepEqual([out.recorded, out.passed, out.failed, out.notPlayed], [true, 1, 1, 0]);
    // The check read the version under check and the mode from its input.
    assert.deepEqual(plays.map((p) => [p.journey, p.version, p.mode]).sort(), [["signup", "v1", "free"], ["tabs", "v1", "free"]]);
    const [app] = out.apps;
    assert.equal(app!.version, "v1");
    const signup = app!.journeys.find((r) => r.journey === "signup")!;
    assert.deepEqual([signup.status, signup.played, signup.verdict, signup.walkthrough], [
      "refuted",
      true,
      "Stopped at step 3 (tap): expected Sign up; saw no such button.",
      "/jobs/j-1/files/walkthroughs/signup/walkthrough.json",
    ]);
    assert.deepEqual(await rows(), [["signup", "refuted"], ["tabs", "supported"]]);

    // Evidence is ABOUT the version played, its walkthrough on the source.
    const ledger = await verifier.appLedger("glimmer");
    const tabs = ledger.find((c) => c.text === "A visitor can open each tab")!;
    assert.equal(tabs.latest?.about, "h1");
    assert.deepEqual(tabs.latest?.locator, { url: "/jobs/j-1/files/walkthroughs/tabs/walkthrough.json", file: "walkthroughs/tabs/walkthrough.json" });
    assert.equal(tabs.latest?.mode, "observed");

    // A second play of the same version appends: the newest decides.
    script.signup = {};
    await journeys.verify({ apps: ["glimmer"], journeys: ["signup"], mode: "free" }, step);
    assert.deepEqual(await rows(), [["signup", "supported"], ["tabs", "supported"]]);

    // A new version: the claims stay, and read stale until played again.
    await ws.publishApp("glimmer", "h2", manifestSchema.parse({ title: "Glimmer 2" }));
    const [again] = await journeys.record(["glimmer"]);
    assert.deepEqual([again!.added, again!.existing, again!.retired], [0, 2, 0]);
    assert.deepEqual(await rows(), [["signup", "stale"], ["tabs", "stale"]]);
  });

  it("a journey whose file goes, or whose claim changes, retires its claim; a play that never reached the app writes nothing; a judged one is asserted", async () => {
    await writeJourneys({ tabs: journeyFile("A visitor can open each tab"), signup: journeyFile("A visitor can sign up") });
    await journeys.record(["glimmer"]);
    await writeJourneys({ tabs: journeyFile("A visitor can open all five tabs") });
    const [r] = await journeys.record(["glimmer"]);
    assert.deepEqual([r!.added, r!.existing, r!.retired], [1, 0, 2]);
    const listed = await claims.listClaims({ kind: "app", name: "glimmer" });
    assert.ok("ok" in listed);
    assert.deepEqual(listed.claims.map((c) => c.text), ["A visitor can open all five tabs"]);

    // The throwaway strut would not start: said why, nothing recorded.
    script.tabs = { pass: false, failed: { step: 0, verb: "setup", expected: "the journey's throwaway strut and browser", seen: "no browser" } };
    const out = await journeys.verify({ apps: ["glimmer"], mode: "free" }, step);
    assert.deepEqual([out.passed, out.failed, out.notPlayed], [0, 0, 1]);
    assert.equal(out.apps[0]!.journeys[0]!.notPlayed, "not played (setup): no browser");
    assert.deepEqual(await rows(), [["tabs", "unknown"]]);

    // A `judge` asked a model: the verdict is a model's word.
    script.tabs = { judged: 1, cost: 0.02 };
    const full = await journeys.verify({ apps: ["glimmer"], mode: "full" }, step);
    assert.equal(full.cost, 0.02);
    const row = full.apps[0]!.journeys[0]!;
    assert.deepEqual([row.status, row.asserted], ["supported", true]);
  });
});
