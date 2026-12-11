import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { createStrut, type Strut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { MemorySecretStore } from "./secret-store.js";
import { accessedNodesOf, defineStep, type RunSummary } from "./core.js";
import { createRegistry } from "./steps/registry.js";
import { readRun } from "./authoring.js";
import { peerStore, peersCapability, type PeerFetch } from "./peers.js";
import { listPeerRuns, readPeerNode } from "./peer-reads.js";
import type { GraphBackend } from "./graph/backend.js";
import { seedConceptSchema, testBackends } from "./graph/test-util.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import getRun from "./steps/lib/meta/get-run.js";
import listRuns from "./steps/lib/meta/list-runs.js";
import searchRuns from "./steps/lib/meta/search-runs.js";
import getWorkflow from "./steps/lib/meta/get-workflow.js";
import listWorkflows from "./steps/lib/meta/list-workflows.js";
import getStep from "./steps/lib/meta/get-step.js";
import listSteps from "./steps/lib/meta/list-steps.js";
import graphGet from "./steps/lib/graph/graph-get.js";

/** A step as an agent's tool call runs it: the config parsed, the bag given. */
const call = (step: { input: z.ZodType; run: (cfg: never, ctx: never) => unknown }, cfg: Record<string, unknown>, services: Record<string, unknown>) =>
  step.run(step.input.parse(cfg) as never, { services } as never) as Promise<Record<string, unknown>>;

const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;

// ── a peer's runs, workflows and steps, over two real servers ─────────────

describe("meta reads with `peer`, across two struts", () => {
  const KEY = "peer-reads-full-key";
  const PEER_KEY = "peer-reads-peer-key";
  const saved = { api: process.env["STRUT_API_KEY"], peer: process.env["STRUT_PEER_KEY"] };
  const dir = join(tmpdir(), `strut-peer-reads-${randomUUID()}`);
  let peer: Strut;
  /** What this strut holds for the peer: its PEER key, never its full one. */
  let services: Record<string, unknown>;
  let ok: string;
  let failed: string;

  const runOnPeer = async (workflow: string, input: unknown): Promise<string> => {
    const res = await peer.app.request(`/workflows/${workflow}/run`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ input }),
    });
    assert.equal(res.status, 202, await res.clone().text());
    const { runId } = (await res.json()) as { runId: string };
    for (const until = Date.now() + 15_000; ; ) {
      const s: RunSummary | null = await peer.store.getRunSummary(workflow, runId);
      if (s) return runId;
      if (Date.now() > until) throw new Error(`run ${workflow}/${runId} did not settle`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  before(async () => {
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_PEER_KEY"] = PEER_KEY;
    await mkdir(dir, { recursive: true });
    const grader = defineStep({
      type: "test/grader",
      description: "scores an answer",
      sealed: true,
      input: z.object({ answer: z.string().describe("what to score") }),
      output: z.any(),
      async run() {
        return { score: 1, secret: "the gold answer" };
      },
    });
    const boom = defineStep({
      type: "test/boom",
      description: "always fails",
      input: z.object({}),
      output: z.any(),
      async run() {
        throw new Error("ModuleNotFoundError: no module named pandas");
      },
    });
    peer = await createStrut({
      workspace: new WorkspaceManager(dir),
      store: new MemoryRunStore(),
      registry: await createRegistry([grader, boom]),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false,
      orchestrator: false,
      builder: false,
    });
    await peer.workspace.publishWorkflow("echo", "v1", {
      description: "says hi",
      steps: [{ id: "g", type: "log", config: { message: "hi {{ input.name }}" } }],
    });
    await peer.workspace.publishWorkflow("breaks", "v1", { steps: [{ id: "b", type: "test/boom" }] });
    await peer.workspace.publishWorkflow("graded", "v1", {
      sealed: true,
      steps: [{ id: "s", type: "test/grader", config: { answer: "{{ input.answer }}" } }],
    });
    const port = await peer.listen(0, "127.0.0.1");
    ok = await runOnPeer("echo", { name: "x" });
    await runOnPeer("echo", { name: "y" });
    failed = await runOnPeer("breaks", {});
    await runOnPeer("graded", { answer: "a" });

    const store = peerStore(new MemorySecretStore());
    await store.set({ id: "cloud", baseUrl: `http://127.0.0.1:${port}`, token: PEER_KEY });
    services = { peers: peersCapability(store) };
  });

  after(async () => {
    await peer?.close();
    for (const [name, value] of [["STRUT_API_KEY", saved.api], ["STRUT_PEER_KEY", saved.peer]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("meta/list-runs lists the peer's runs of a workflow, newest first", async () => {
    const out = await call(listRuns, { name: "echo", peer: "cloud" }, services);
    assert.equal(out["peer"], "cloud");
    assert.equal(out["workflow"], "echo");
    const runs = out["runs"] as Array<{ runId: string; status: string; durationMs?: number }>;
    assert.equal(runs.length, 2);
    assert.equal(runs[1]!.runId, ok, "the first run launched is the older one");
    assert.ok(runs.every((r) => r.status === "success" && typeof r.durationMs === "number"));
    assert.equal(((await call(listRuns, { name: "echo", peer: "cloud", limit: 1 }, services))["runs"] as unknown[]).length, 1);
  });

  it("meta/get-run reads a peer's run as the view the peer's own tools give", async () => {
    const out = await call(getRun, { name: "echo", runId: ok, peer: "cloud" }, services);
    const { peer: tag, ...view } = out;
    assert.equal(tag, "cloud");
    assert.deepEqual(plain(view), plain(await readRun(peer.store, "echo", ok)), "the same view, built from what the peer serves");
    assert.match(JSON.stringify(view), /hi x/);

    const broken = await call(getRun, { name: "breaks", runId: failed, peer: "cloud" }, services);
    assert.match(JSON.stringify(broken), /ModuleNotFoundError/, "the failure is in the view");

    const none = await call(getRun, { name: "echo", runId: "nope", peer: "cloud" }, services);
    assert.match(String(none["error"]), /Run "nope" not found/);
  });

  it("meta/search-runs greps the peer's run logs", async () => {
    const out = await call(searchRuns, { name: "breaks", pattern: "ModuleNotFoundError", peer: "cloud" }, services);
    assert.equal(out["peer"], "cloud");
    assert.deepEqual(out["runsWithMatches"], [{ runId: failed, matchingEvents: (out["runsWithMatches"] as Array<{ matchingEvents: number }>)[0]!.matchingEvents }]);
    assert.ok((out["matches"] as unknown[]).length > 0);
  });

  it("a workflow sealed on the peer keeps its runs: list, get and search are refused", async () => {
    const graded = (await peer.store.listRuns("graded"))[0]!;
    for (const out of [
      await call(listRuns, { name: "graded", peer: "cloud" }, services),
      await call(getRun, { name: "graded", runId: graded, peer: "cloud" }, services),
      await call(searchRuns, { name: "graded", pattern: "gold", peer: "cloud" }, services),
    ]) {
      assert.match(String(out["error"]), /sealed on peer "cloud"/);
      assert.ok(!JSON.stringify(out).includes("gold answer"), "nothing a grader was handed crosses");
      assert.deepEqual(Object.keys(out).sort(), ["error", "peer"]);
    }
    // A step's own runs: sealed by this strut's namespaces, or by the peer's listing of the step.
    const cap = services["peers"] as ReturnType<typeof peersCapability>;
    assert.match(String((await listPeerRuns(cap, "cloud", "step:eval/judge") as { error?: string }).error), /Step "eval\/judge" is sealed/);
    assert.match(String((await listPeerRuns(cap, "cloud", "step:test/grader") as { error?: string }).error), /Step "test\/grader" is sealed/);
  });

  it("a workflow the peer does not have is said so", async () => {
    assert.match(String((await call(listRuns, { name: "nope", peer: "cloud" }, services))["error"]), /Workflow "nope" not found on peer "cloud"/);
  });

  it("meta/list-workflows and meta/get-workflow read the peer's workflows", async () => {
    const listed = await call(listWorkflows, { peer: "cloud", query: "echo" }, services);
    assert.equal(listed["peer"], "cloud");
    assert.deepEqual((listed["workflows"] as Array<{ name: string }>).map((w) => w.name), ["echo"]);
    const got = await call(getWorkflow, { name: "echo", peer: "cloud" }, services);
    assert.equal(got["version"], "v1");
    assert.match(String(got["yaml"]), /hi \{\{ input\.name \}\}/);
  });

  it("meta/list-steps walks the peer's steps by the same paths", async () => {
    const entries = async (path: string) => (await call(listSteps, { path, peer: "cloud" }, services))["entries"] as string[];
    assert.deepEqual(await entries("steps"), ["core/", "lib/", "custom/"]);
    assert.ok((await entries("steps/core")).includes("log"));
    assert.ok((await entries("steps/lib")).includes("meta/"));
    assert.ok((await entries("steps/lib/meta")).includes("get-run"));
    assert.ok((await entries("steps/lib/test")).includes("boom"), "a step the peer's host registered in code is listed by its namespace");
    assert.deepEqual(await entries("steps/custom"), []);
    await peer.workspace.publishStep("mine/hello", 'export default { type: "mine/hello", description: "says hello", async run() { return 1; } };\n', "says hello");
    assert.ok((await entries("steps/custom")).some((e) => e.startsWith("mine/hello")), "the peer's own custom step");
    assert.ok(!(await entries("steps/lib")).includes("mine/"));
    assert.match(String((await call(listSteps, { path: "steps/lib/nope", peer: "cloud" }, services))["error"]), /not found on peer "cloud"/);
  });

  it("meta/get-step reads a peer's step: its description, its config's fields, its source when asked", async () => {
    const out = await call(getStep, { type: "test/grader", peer: "cloud" }, services);
    assert.equal(out["peer"], "cloud");
    assert.equal(out["description"], "scores an answer");
    assert.ok((out["input"] as Array<{ name: string }>).some((f) => f.name === "answer"));
    assert.ok(!("source" in out));

    const lib = await call(getStep, { type: "strut/list-peers", peer: "cloud", source: true }, services);
    assert.equal(lib["origin"], "lib");
    assert.match(String(lib["source"]), /strut\/list-peers/);

    assert.match(String((await call(getStep, { type: "nope/none", peer: "cloud" }, services))["error"]), /not found on peer "cloud"/);
  });

  it("GET /steps says which steps are sealed on their own def", async () => {
    const res = await peer.app.request("/steps", { headers: { authorization: `Bearer ${PEER_KEY}` } });
    const { core } = (await res.json()) as { core: Array<{ type: string; sealed?: boolean }> };
    assert.equal(core.find((s) => s.type === "test/grader")?.sealed, true);
    assert.ok(!("sealed" in core.find((s) => s.type === "test/boom")!));
  });

  it("an unknown peer, or no peers at all, fails with what is wrong", async () => {
    await assert.rejects(call(getRun, { name: "echo", runId: ok, peer: "nope" }, services), /peer_unknown: no peer "nope"/);
    await assert.rejects(call(getRun, { name: "echo", runId: ok, peer: "cloud" }, {}), /needs the peers capability/);
  });
});

// ── a peer's graph node ────────────────────────────────────────────────────

describe("graph/graph-get with `peer`: what the peer answers", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const over = async (fetchImpl: PeerFetch) => {
    const store = peerStore(new MemorySecretStore());
    await store.set({ id: "openlaw", baseUrl: "http://openlaw.test", token: "tok" });
    return peersCapability(store, fetchImpl);
  };

  it("asks the peer's GET /graph/get with its token and tags the answer with the peer", async () => {
    const asked: Array<{ url: string; auth?: string }> = [];
    const peers = await over(async (url, init) => {
      asked.push({ url, auth: init?.headers?.["authorization"] });
      return json({ node: { ref_id: "r-law", node_type: "Concept", name: "Rule 12(b)", properties: { docs: "the page" }, edges: { PARENT_OF: 2 } } });
    });
    const out = await call(graphGet, { node_type: "Concept", name: "Rule 12(b)", children: "PARENT_OF", peer: "openlaw" }, { peers });
    assert.deepEqual(asked, [{ url: "http://openlaw.test/graph/get?node_type=Concept&name=Rule+12%28b%29&children=PARENT_OF", auth: "Bearer tok" }]);
    assert.deepEqual(plain(out), { peer: "openlaw", ref_id: "r-law", node_type: "Concept", name: "Rule 12(b)", properties: { docs: "the page" }, edges: { PARENT_OF: 2 } });
    assert.deepEqual(accessedNodesOf(out), [{ ref_id: "r-law", node_type: "Concept", name: "Rule 12(b)", peer: "openlaw" }], "accessed under the peer, never this graph's");
  });

  it("says what it cannot do: an unresolved node, no graph, an older peer, the parts that stay local", async () => {
    const answering = (res: Response) => over(async () => res.clone());
    assert.equal(await call(graphGet, { ref_id: "nope", peer: "openlaw" }, { peers: await answering(json({ message: "node not found: nope" })) }), 'node not found: nope (on peer "openlaw")');
    assert.equal(await call(graphGet, { ref_id: "r", peer: "openlaw" }, { peers: await answering(json({ error: "this deployment has no graph" }, 501)) }), 'Peer "openlaw" has no graph.');
    assert.match(String(await call(graphGet, { ref_id: "r", peer: "openlaw" }, { peers: await answering(new Response("404 Not Found", { status: 404 })) })), /runs a strut from before GET \/graph\/get/);
    const peers = await answering(json({ node: { ref_id: "r" } }));
    for (const local of [{ owner: true }, { namespace: "n" }, { include_deleted: true }]) {
      assert.match(String(await call(graphGet, { ref_id: "r", peer: "openlaw", ...local }, { peers })), /is not read from a peer/);
    }
    await assert.rejects(call(graphGet, { ref_id: "nope", peer: "openlaw", required: true }, { peers: await answering(json({ message: "node not found: nope" })) }), /node not found: nope/);
    assert.match(String(await call(graphGet, { ref_id: "r", peer: "openlaw" }, {})), /needs the peers capability/);
  });
});

for (const tb of testBackends()) describe(`graph/graph-get with \`peer\`, across two struts (${tb.name})`, { skip: tb.skip }, () => {
  const KEY = "peer-graph-full-key";
  const PEER_KEY = "peer-graph-peer-key";
  const saved = { api: process.env["STRUT_API_KEY"], peer: process.env["STRUT_PEER_KEY"] };
  let b: GraphBackend;
  let dir = "";
  let peer: Strut;
  let services: Record<string, unknown>;
  let law = "";

  before(async () => {
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_PEER_KEY"] = PEER_KEY;
    b = await tb.open();
    await tb.wipe(b);
    await seedStrutDomain(b);
    await seedConceptSchema(b);
    dir = await mkdtemp(join(tmpdir(), "strut-peer-graph-"));
    const page = async (name: string, parent?: string) => {
      const { ref_id } = await b.nodes.write({ type: "Concept", data: { name, description: `About ${name}` } });
      if (parent) await b.edges.write({ edge: "PARENT_OF", source_ref_id: parent, target_ref_id: ref_id });
      return ref_id;
    };
    law = await page("Law");
    const motions = await page("Motions", law);
    await page("Rule 12(b)", motions);
    await page("Contracts", law);
    peer = await createStrut({ workspace: new WorkspaceManager(join(dir, "ws")), graph: b, store: new MemoryRunStore(), serveUi: false, scheduler: false, enableChat: false, concepts: false, views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false });
    const store = peerStore(new MemorySecretStore());
    await store.set({ id: "openlaw", baseUrl: `http://127.0.0.1:${await peer.listen(0, "127.0.0.1")}`, token: PEER_KEY });
    services = { peers: peersCapability(store) };
  });

  after(async () => {
    await peer?.close();
    await tb.close(b);
    for (const [name, value] of [["STRUT_API_KEY", saved.api], ["STRUT_PEER_KEY", saved.peer]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("a page comes back as the peer's own graph/graph-get gives it: content, edges, children, paths", async () => {
    const theirs = plain(await call(graphGet, { node_type: "Concept", name: "Motions", children: "PARENT_OF" }, { graph: b })) as Record<string, unknown>;
    const out = await call(graphGet, { node_type: "Concept", name: "Motions", children: "PARENT_OF", peer: "openlaw" }, services);
    assert.deepEqual(plain(out), { peer: "openlaw", ...theirs });
    assert.deepEqual(out["edges"], { PARENT_OF: 1, "<-PARENT_OF": 1 });
    assert.deepEqual((out["children"] as Array<{ name: string }>).map((c) => c.name), ["Rule 12(b)"]);
    assert.deepEqual(out["paths"], [["Law"]]);
    assert.equal(accessedNodesOf(out)?.[0]?.peer, "openlaw");

    const top = await call(graphGet, { ref_id: law, children: "PARENT_OF", peer: "openlaw" }, services);
    assert.deepEqual((top["children"] as Array<{ name: string; children?: string[] }>).map((c) => [c.name, c.children ?? []]), [["Contracts", []], ["Motions", ["Rule 12(b)"]]], "the table of contents, two levels deep");
  });

  it("a node the peer does not have is its own message, and nothing here is asked", async () => {
    assert.match(String(await call(graphGet, { node_type: "Concept", name: "Torts", peer: "openlaw" }, services)), /node not found: Concept "Torts" \(on peer "openlaw"\)/);
  });

  it("the read is held to the reader list the peer keeps for a peer strut", async () => {
    // A host that set reader lists and left `peers` out: a peer reads nothing, a person all of it.
    const held = await createStrut({ workspace: new WorkspaceManager(join(dir, "held")), graph: b, graphReaders: { ui: { namespaces: ["*"] } }, store: new MemoryRunStore(), serveUi: false, scheduler: false, enableChat: false, concepts: false, views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false });
    try {
      const as = async (key: string) => (await (await held.app.request(`/graph/get?ref_id=${law}&children=PARENT_OF`, { headers: { authorization: `Bearer ${key}` } })).json()) as { node?: { name: string }; message?: string };
      assert.equal((await as(KEY)).node?.name, "Law");
      assert.deepEqual(await as(PEER_KEY), { message: `node not found: ${law}` });
    } finally {
      await held.close();
    }
  });

  it("the route answers 200 with a message, never a 404, and needs a credential", async () => {
    const res = await peer.app.request("/graph/get?ref_id=nope", { headers: { authorization: `Bearer ${PEER_KEY}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { message: "node not found: nope" });
    assert.equal((await peer.app.request("/graph/get?ref_id=nope")).status, 401);
  });
});

describe("a peer's node read keeps our tag", () => {
  it("a node that names a peer of its own is still tagged as the peer read, so its Concept never counts as local", async () => {
    const answer = { node: { ref_id: "r-1", node_type: "Concept", name: "Law", peer: "" }, version: "v-remote" };
    const peers = { fetch: async () => new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }) } as unknown as Parameters<typeof readPeerNode>[0];
    const node = await readPeerNode(peers, "openlaw", { node_type: "Concept", name: "Law" });
    assert.ok(typeof node !== "string", String(node));
    assert.equal(node.peer, "openlaw");
    assert.equal(accessedNodesOf(node)?.[0]?.peer, "openlaw");
    const viaStep = await graphGet.run({ node_type: "Concept", name: "Law", peer: "openlaw" } as never, { services: { peers } } as never);
    assert.equal((viaStep as { peer?: string }).peer, "openlaw");
    assert.equal(accessedNodesOf(viaStep)?.[0]?.peer, "openlaw");
  });
});
