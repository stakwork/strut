/**
 * `context/pages` over a graph with the pages strut ships, on both engines,
 * with Google's Decisions API played. How it picks is
 * steps/lib/context/pages.test.ts's.
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { accessedNodesOf, type StepContext } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import { seedConcepts, SHIPPED_CONCEPTS } from "../concept-seed.js";
import { createConceptSources } from "../concept-sources.js";
import { jobWorkflowYaml } from "../job-seed.js";
import { runWorkflow } from "../runner.js";
import concept from "../steps/lib/context/concept.js";
import pages from "../steps/lib/context/pages.js";
import { createRegistry } from "../steps/registry.js";
import { decisions } from "../test-util/decisions.js";
import { setEnv } from "../test-util/public-door.js";
import { flowFromYaml } from "../workspace.js";
import type { GraphBackend } from "./backend.js";
import { seedStrutDomain } from "./schema-seed.js";
import { openingSteps, slowLine, testBackends } from "./test-util.js";

for (const tb of testBackends()) describe(`context/pages over the shipped pages on ${tb.name}`, { skip: tb.skip }, () => {
  let b: GraphBackend;
  let played: ReturnType<typeof decisions> | undefined;
  let restoreEnv: () => void;
  before(async () => {
    b = await tb.open();
    restoreEnv = setEnv({ GOOGLE_GENERATIVE_AI_BASE_URL: undefined, GOOGLE_API_KEY: undefined, TYPESAFE_AI_API_KEY: undefined, STRUT_MODELS: undefined });
    await tb.wipe(b);
    if (b.kind === "neo4j") await seedStrutDomain(b);
    await seedConcepts(b, SHIPPED_CONCEPTS);
  });
  after(async () => {
    restoreEnv();
    await tb.close(b);
  });
  afterEach(() => {
    played?.restore();
    played = undefined;
  });
  const ctxOf = () =>
    ({
      runId: "r",
      path: "wf/pages",
      services: { graph: b, conceptSources: createConceptSources({ graph: b, dataDir: "/nonexistent", own: SHIPPED_CONCEPTS }), secrets: { get: async (k: string) => (k === "GOOGLE_API_KEY" ? "g" : undefined) } },
    }) as unknown as StepContext<StrutCapabilities>;
  const run = (cfg: Record<string, unknown>, ctx = ctxOf()) => pages.run(pages.input.parse({ under: "Job", message: "make a small game about otters", maxMs: 30_000, ...cfg }), ctx);

  it("reads the whole tree under `Job`, and hands a page over at the version it was read at", async () => {
    played = decisions({ relevant: { Game: 0.95, App: 0.9, Browser: 0.8 } });
    const out = await run({ have: ["Browser"] });
    const [call] = played.asked;
    const names: string[] = call!.state.candidates.map((c: any) => c.name);
    assert.equal(played.asked.length, 1);
    for (const deep of ["Workflow Builder", "App", "Game", "Requirements First"]) assert.ok(names.includes(deep), `${deep} of ${names}`);
    for (const not of ["Job", "Browser", "Orchestrator"]) assert.ok(!names.includes(not), not);
    assert.equal(out.judged, names.length);
    assert.match(out.text, /^Knowledge on this server — the "Game" Concept in this server's knowledge graph, under Job › Workflow Builder › App\./);
    assert.match(out.text, /\(That is the start of "App", 6000 of its \d+ characters: open the Concept for the rest\.\)$/);
    assert.deepEqual(accessedNodesOf(out)?.map((n) => [n.node_type, n.name, typeof n.version, n.seeded]), [["Concept", "Game", "string", true], ["Concept", "App", "string", true]]);
  });

  it("renders a page as context/concept does, where it sits and what is under it included", async () => {
    played = decisions({ relevant: { "Workflow Builder": 0.9 } });
    const ctx = ctxOf();
    const { text } = await concept.run(concept.input.parse({ name: "Workflow Builder" }), ctx);
    assert.match(text, /under Job\.[^]*- App — [^]*under it: Game/);
    assert.equal((await run({}, ctx)).text, text);
  });

  // As the runner hands a past job's services to its replay: their reads
  // alone, each one not listed as a read refused.
  it("a replay of a past job is handed the pages as they were: one made since is not judged, unless the job is told to follow it", async (t) => {
    const tick = () => new Promise((r) => setTimeout(r, 5));
    await tick();
    const cut = new Date().toISOString();
    await tick();
    const job = await b.reader.getNodeByKey("Concept", "concept-job");
    const page = await b.nodes.write({ type: "Concept", data: { name: "Otters", description: "Anything about otters", docs: "OTTER DOCS." } });
    await b.edges.write({ edge: "PARENT_OF", source_ref_id: job!.ref_id, target_ref_id: page.ref_id });
    const warned = t.mock.method(console, "warn", () => {});
    const flow = flowFromYaml("replay", "v1", "name: replay\nsteps:\n  - id: pages\n    type: context/pages\n    config: { under: Job, message: a page about otters, maxMs: 30000 }\n");
    const names = async (trial?: object) => {
      played?.restore();
      played = decisions({ relevant: { Otters: 0.95, "Artifact Design Style": 0.9 } });
      const res = await runWorkflow(flow, {}, await createRegistry([]), { services: ctxOf().services as never, ...(trial ? { trial } : {}) } as never);
      assert.equal(res.status, "success", JSON.stringify(res.error));
      const out = res.output as { text: string; kept?: Array<{ name: string }> };
      return [out.kept?.map((k) => k.name), out.text.includes("OTTER DOCS."), played.asked[0]?.state.candidates.some((c: any) => c.name === "Otters")];
    };
    assert.deepEqual(await names(), [["Otters", "Artifact Design Style"], true, true]);
    assert.deepEqual(await names({ case: "c", claims: [], cut }), [["Artifact Design Style"], false, false]);
    assert.deepEqual(await names({ case: "c", claims: [], cut, pages: ["Otters"] }), [["Otters", "Artifact Design Style"], true, true]);
    assert.deepEqual(warned.mock.calls.map((c) => String(c.arguments[0])).filter((m) => /context\/pages|refused/.test(m)), [], "nothing it reads is refused there");
  });

  // Every read of a LadybugDB file waits in one line: with a read of its own
  // for each page, the step's time was gone before the pages came.
  it("beside the job's other opening steps, every read in one slow line, the turn still gets its pages in full", async () => {
    const flow = flowFromYaml("opening", "v1", await jobWorkflowYaml({ memoryConcept: "Organization" }));
    const steps = openingSteps(flow);
    assert.deepEqual(steps.map((s) => s.id), ["concepts", "kindPage", "recent", "memory", "pages"]);
    const line = slowLine(b, 15);
    played = decisions({ relevant: { Browser: 0.95, App: 0.9, Game: 0.8 } });
    try {
      const events: any[] = [];
      const res = await runWorkflow({ ...flow, steps }, { prompt: "look at the checkout on a phone", kind: "Workflow Builder", session: "s-opening" }, await createRegistry([]), { services: ctxOf().services as never, onEvent: (e) => void events.push(e) });
      assert.equal(res.status, "success", JSON.stringify(res.error));
      const out = events.find((e) => e.type === "step.end" && e.path.endsWith("/pages")).output;
      assert.deepEqual([out.kept?.map((k: any) => k.name), out.sent?.length], [["Browser", "App", "Game"], 3], JSON.stringify([out, line.reads()]));
    } finally {
      line.restore();
    }
  });
});
