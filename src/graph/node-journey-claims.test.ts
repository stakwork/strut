/**
 * A workspace's journeys are claims about its node
 * (plans/workspace-journey-claims.md), end to end on a graph: a node of a
 * PACKAGE's type (the strut-code package's `Workspace`, registered as its
 * install registers it), its journeys recorded as its claims, each web play
 * written as their evidence ABOUT the node and sourced to the run that
 * played it, the commits on that source, and each claim's status — stale
 * once a later play saw other commits without it. Strut names no such type.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunEvent, StepRegistry } from "../core.js";
import { coreRegistry } from "../steps/registry.js";
import journeysClaims from "../steps/lib/journeys/claims.js";
import appJourney from "../steps/lib/app/journey.js";
import { MemoryRunStore } from "../store.js";
import { buildClaimsAuthoring, nodeJourneyCheckSpec, type ClaimsAuthoring } from "../claims-authoring.js";
import { withoutSealed } from "../ledger.js";
import { createVerifier, type Verifier } from "../verify.js";
import { journeyCheckResult, journeyRows, nodeVersion } from "../journeys/claims.js";
import type { JourneyResult } from "../journeys/result.js";
import { parseTypeFile } from "../packages/graph-types.js";
import { manifestSchema } from "../apps/manifest.js";
import { registerTypes } from "../apps/graph-types.js";
import type { GraphBackend } from "./backend.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { testBackends } from "./test-util.js";

/** The strut-code package's `graph/Workspace.yaml`, as it ships. */
const WORKSPACE_TYPE = "type_description: A set of the box's repositories worked on together\nattributes:\n  name: string\n  note: ?string\nkey_spec: name\nindex: [name]\ntitle_key: name\n";
const NODE = "Workspace/stadeum";
const KEY = "stadeum/pods/journeys";

for (const tb of testBackends()) describe(`a node's journey claims on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  let dir: string;
  let store: MemoryRunStore;
  let claims: ClaimsAuthoring;
  let verifier: Verifier;
  let ws: GraphWorkspaceStore;
  const registry: StepRegistry = { ...coreRegistry(), [journeysClaims.type]: journeysClaims, [appJourney.type]: appJourney } as StepRegistry;

  const result = (journey: string, over: Partial<JourneyResult> = {}): JourneyResult => ({
    journey,
    claim: "",
    layer: "app",
    pass: true,
    notJudged: [],
    cost: 0,
    walkthrough: `/jobs/j-1/files/walkthroughs/${journey}/walkthrough.json`,
    ...over,
  });

  /** A play as the pods package's run makes it: a run of its workflow, in
   *  the store as it would be in flight, and what strut's web runner
   *  measured, recorded as `journeys.web` with `node` records it. */
  const play = async (runId: string, commits: Record<string, string>, results: JourneyResult[], journeys = [{ journey: "sign-in", claim: "The test user signs in" }, { journey: "invite", claim: "An admin invites a member" }]) => {
    await store.append(KEY, runId, { ts: new Date().toISOString(), runId, path: KEY, type: "run.start", input: { workspace: "stadeum" }, job: "j-1" } as RunEvent);
    const outcome = await claims.reconcileNodeClaims(NODE, journeys);
    const recorded = await verifier.recordNodePlay(NODE, {
      key: KEY,
      runId,
      version: nodeVersion(commits),
      commits,
      mode: "free",
      job: "j-1",
      results: results.map((r) => ({ journey: r.journey, check: journeyCheckResult(r) })),
    });
    return { outcome, recorded, rows: journeyRows(recorded.claims) };
  };
  const statuses = async () => journeyRows(await verifier.nodeLedger(NODE)).map((r) => [r.journey, r.status] as const);

  before(async () => {
    backend = await tb.open();
    dir = await mkdtemp(join(tmpdir(), "strut-node-journey-claims-"));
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
    store = new MemoryRunStore();
    const getRegistry = async () => registry;
    claims = buildClaimsAuthoring({ graph: backend, workspace: ws, getRegistry });
    verifier = createVerifier({ graph: backend, store, workspace: ws, services: () => ({ dataDir: dir }), getRegistry });
    // The package's type, registered as its install registers it, and its node.
    const type = parseTypeFile("Workspace", "graph/Workspace.yaml", WORKSPACE_TYPE);
    await registerTypes(backend, [type.input], []);
    backend.schemas.invalidate();
    await backend.nodes.write({ type: "Workspace", data: { name: "stadeum" } }, "upsert");
  });

  it("records each journey as a claim about the node; a play's results are its evidence; refuted, then stale on other commits, then supported", async () => {
    const first = await play("1790000000001", { app: "aaa111", api: "bbb222" }, [result("sign-in"), result("invite", { pass: false, failed: { step: 3, verb: "tap", expected: "a button named Invite", seen: "no such button" } })]);
    assert.deepEqual([first.outcome.added, first.outcome.existing, first.outcome.retired, first.outcome.error], [2, 0, 0, undefined]);
    assert.deepEqual(first.rows.map((r) => [r.journey, r.status, r.played]), [["invite", "refuted", true], ["sign-in", "supported", true]]);
    const invite = first.rows.find((r) => r.journey === "invite")!;
    assert.equal(invite.verdict, "Stopped at step 3 (tap): expected a button named Invite; saw no such button.");
    assert.equal(invite.walkthrough, "/jobs/j-1/files/walkthroughs/invite/walkthrough.json");

    // The claims: about the node, each with one external check named by its
    // journey, `manual`, spoken by the file.
    const listed = await claims.listClaims({ kind: "node", name: NODE });
    assert.ok("ok" in listed, JSON.stringify(listed));
    assert.deepEqual(
      listed.claims.map((c) => [c.text, c.speaker, c.checks.map((k) => [k.name, k.type ?? null, k.policy])]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      [
        ["An admin invites a member", "yaml", [["invite", null, "manual"]]],
        ["The test user signs in", "yaml", [["sign-in", null, "manual"]]],
      ],
    );
    // The evidence is ABOUT the node, the version and commits on its source:
    // the run that played it.
    const ledger = await verifier.nodeLedger(NODE);
    const signIn = ledger.find((c) => c.text === "The test user signs in")!;
    assert.equal(signIn.latest?.about, nodeVersion({ app: "aaa111", api: "bbb222" }));
    assert.equal(signIn.latest?.mode, "observed");
    assert.deepEqual(signIn.latest?.locator, { url: "/jobs/j-1/files/walkthroughs/sign-in/walkthrough.json", file: "walkthroughs/sign-in/walkthrough.json" });
    assert.deepEqual((await verifier.reader.subjectsOf(signIn.id)).map((s) => s.subject), [{ kind: "node", name: NODE }]);
    const [evidence] = await verifier.reader.evidenceFor(signIn.id, { kind: "node", name: NODE });
    assert.equal(evidence!.source?.run_id, "1790000000001");
    assert.deepEqual(evidence!.source?.context?.commits, { app: "aaa111", api: "bbb222" });

    // A later play of one journey on other commits: the other is stale.
    await new Promise((r) => setTimeout(r, 1_100)); // a second later: evidence is ordered by the second
    await play("1790000000002", { app: "aaa112", api: "bbb222" }, [result("invite")]);
    assert.deepEqual(await statuses(), [["invite", "supported"], ["sign-in", "stale"]]);

    // Both played on those commits: both current.
    await play("1790000000003", { api: "bbb222", app: "aaa112" }, [result("sign-in"), result("invite")]);
    assert.deepEqual(await statuses(), [["invite", "supported"], ["sign-in", "supported"]]);
  });

  it("a journey whose file goes, or whose claim changes, retires its claim; a play that never reached the app writes nothing; a judged one is asserted", async () => {
    await play("1790000000011", { app: "aaa111" }, [result("sign-in"), result("invite")]);
    const { outcome, rows } = await play("1790000000012", { app: "aaa111" }, [result("sign-in", { pass: false, failed: { step: 0, verb: "env", expected: "API_KEY set where the app runs", seen: "it is not set" } })], [
      { journey: "sign-in", claim: "The test user signs in with the Dev toggle" },
    ]);
    assert.deepEqual([outcome.added, outcome.existing, outcome.retired], [1, 0, 2]);
    // Step 0 never reached the app: nothing written, and the row says why.
    assert.deepEqual(rows.map((r) => [r.journey, r.claim, r.status, r.notPlayed]), [["sign-in", "The test user signs in with the Dev toggle", "unknown", "not played (env): it is not set"]]);

    await play("1790000000013", { app: "aaa111" }, [result("sign-in", { judged: 1, cost: 0.02 })], [{ journey: "sign-in", claim: "The test user signs in with the Dev toggle" }]);
    const [row] = journeyRows(await verifier.nodeLedger(NODE));
    assert.deepEqual([row!.status, row!.asserted], ["supported", true]);
  });

  it("a claim another door wrote about the node (node/add-claim, POST /claims) is no journey's: a play leaves it, even one whose external check shares a journey's name", async () => {
    await claims.reconcileNodeClaims(NODE, [{ journey: "sign-in", claim: "The test user signs in" }]);
    const person = { publisher: "person", scoped: false };
    const qa = await claims.addClaim({ subjects: [{ kind: "node", name: NODE }], text: "A reviewer signs off on the release", checks: [{ name: "qa-signoff", description: "A reviewer reads the release notes; no code can judge them" }] }, person);
    assert.ok("ok" in qa, JSON.stringify(qa));
    const named = await claims.addClaim({ subjects: [{ kind: "node", name: NODE }], text: "Sign-in is reviewed by hand", checks: [{ name: "sign-in", description: "A person signs in by hand on the release build" }] }, person);
    assert.ok("ok" in named, JSON.stringify(named));

    // The journeys change: "sign-in" goes, "invite" comes. Only the journey's own claim is retired.
    const { outcome } = await play("1790000000011", { app: "aaa111" }, [result("invite")], [{ journey: "invite", claim: "An admin invites a member" }]);
    assert.deepEqual([outcome.added, outcome.existing, outcome.retired, outcome.error], [1, 0, 1, undefined]);
    const listed = await claims.listClaims({ kind: "node", name: NODE });
    assert.ok("ok" in listed, JSON.stringify(listed));
    assert.deepEqual(listed.claims.map((c) => c.text).sort(), ["A reviewer signs off on the release", "An admin invites a member", "Sign-in is reviewed by hand"]);
    // The play recorded evidence on the journey's claim alone.
    assert.deepEqual((await verifier.nodeLedger(NODE)).filter((c) => c.latest).map((c) => c.text), ["An admin invites a member"]);
  });

  it("a sealed claim a play judges is marked sealed in the play's result, and its ledger leaves it out", async () => {
    await claims.reconcileNodeClaims(NODE, [{ journey: "sign-in", claim: "The test user signs in" }]);
    const sealedClaim = await claims.addClaim(
      { subjects: [{ kind: "node", name: NODE }], text: "An eval's sign-in rubric", checks: [{ name: "sign-in", description: nodeJourneyCheckSpec("sign-in").description }], sealed: true },
      { publisher: "person", scoped: false },
    );
    assert.ok("ok" in sealedClaim, JSON.stringify(sealedClaim));
    const { recorded } = await play("1790000000021", { app: "aaa111" }, [result("sign-in")], [{ journey: "sign-in", claim: "The test user signs in" }]);
    const mine = recorded.checks.find((c) => c.claimId === sealedClaim.id);
    assert.equal(mine?.sealed, true, "the sealed claim's outcome says so");
    assert.equal(recorded.checks.filter((c) => !c.sealed).length, 1);
    assert.ok(!recorded.claims.some((c) => c.id === sealedClaim.id), "the ledger shows no sealed claim");
    assert.deepEqual(withoutSealed(recorded).checks.map((c) => c.claimId), recorded.checks.filter((c) => !c.sealed).map((c) => c.claimId));
  });

  it("never takes strut's own type: an app named as a node keeps its claims", async () => {
    await ws.publishApp("shop", "h1", manifestSchema.parse({ title: "Shop" }));
    const app = { kind: "app", name: "shop" } as const;
    assert.equal((await claims.reconcileAppClaims([{ app: "shop", journeys: [{ journey: "home", claim: "The home page opens" }] }]))[0]?.added, 1);
    const outcome = await claims.reconcileNodeClaims("StrutApp/shop", [{ journey: "other", claim: "Something else" }]);
    assert.match(outcome.error ?? "", /of a package's type/);
    assert.deepEqual((await verifier.reader.claimsFor(app)).map((c) => c.claim_text), ["The home page opens"]);
  });

  it("is read by `journeys/claims`; a node that is not in the graph records nothing and says so; a name that is not <Type>/<name> is refused", async () => {
    await play("1790000000021", { app: "aaa111" }, [result("sign-in")]);
    const read = await journeysClaims.run({ type: "Workspace", name: "stadeum" }, {
      services: { journeys: { nodeClaims: async (n: { type: string; name: string }) => ({ node: `${n.type}/${n.name}`, journeys: journeyRows(await verifier.nodeLedger(`${n.type}/${n.name}`)) }) } },
    } as never);
    assert.deepEqual((read as { node: string; journeys: Array<{ journey: string; status: string }> }).journeys.map((r) => [r.journey, r.status]), [["invite", "unknown"], ["sign-in", "supported"]]);

    const missing = await claims.reconcileNodeClaims("Workspace/nowhere", [{ journey: "sign-in", claim: "The test user signs in" }]);
    assert.match(missing.error ?? "", /node "Workspace\/nowhere" is not in the graph/);
    assert.match((await claims.reconcileNodeClaims("stadeum", [])).error ?? "", /<Type>\/<name>/);
    assert.match((await claims.reconcileNodeClaims("Work space/x", [])).error ?? "", /<Type>\/<name>/);
  });
});
