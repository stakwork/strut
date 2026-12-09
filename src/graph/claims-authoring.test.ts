/**
 * Claim + check authoring (plans/claims.md §2): the graph writer's
 * invariants, the policy layer (defaults, publisher scoping, the grader
 * deny-list), and both doors — the `claims` arg on the publish tools and
 * the standalone claim / check tools — over a live graph-backed workspace.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineStep, type StepRegistry } from "../core.js";
import { coreRegistry } from "../steps/registry.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";
import { AI_PUBLISHER, buildAuthoringCapability, type AuthoringCapability } from "../authoring.js";
import { buildTools } from "../ai/tools.js";
import { CLAIMS_SECTION, buildSystem } from "../ai/prompts.js";
import { buildClaimsAuthoring, type ClaimActor, type ClaimsAuthoring } from "../claims-authoring.js";
import { claimSpecSchema } from "../claims-schemas.js";
import type { GraphBackend } from "./backend.js";
import type { JobView } from "../job-index.js";
import { evidenceId } from "./claims.js";
import { GraphWorkspaceStore } from "./workspace-store.js";
import { anyNode, nodeCount, rawWrite, testBackends } from "./test-util.js";


// ── Pure ────────────────────────────────────────────────────────────────────

// (The sealed check itself — namespaces, defs, closures — is src/sealed.test.ts.)
describe("claims schemas (pure)", () => {
  it("the tool schema requires text and at least one check", () => {
    assert.ok(claimSpecSchema.safeParse({ text: "t", checks: [{ type: "exec", config: { command: "true" } }] }).success);
    assert.ok(claimSpecSchema.safeParse({ text: "t", checks: [{ description: "listen to the cut" }] }).success);
    assert.ok(!claimSpecSchema.safeParse({ text: "t", checks: [] }).success);
    assert.ok(!claimSpecSchema.safeParse({ text: "t", checks: [{ type: "exec", sampleRate: 2 }] }).success);
  });
});

describe("filesystem workspace: no claims layer (pure)", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-claims-fs-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("no claim tool, no `claims` arg, no prompt section; the meta twins answer with an error", async () => {
    const workspace = new WorkspaceManager(dir);
    const deps = { workspace, registry: {} as StepRegistry, store: new MemoryRunStore(), getRegistry: async () => ({}) as StepRegistry };
    const tools = buildTools(deps) as Record<string, { inputSchema: z.ZodObject }>;
    for (const t of ["add_claim", "list_claims", "edit_claim", "retire_claim", "attach_claim", "detach_claim", "add_check", "edit_check", "retire_check"]) {
      assert.equal(tools[t], undefined, t);
    }
    assert.ok(!("claims" in tools["create_step"]!.inputSchema.shape) && !("claims" in tools["edit_workflow"]!.inputSchema.shape));
    assert.ok(!(await buildSystem(deps)).includes(CLAIMS_SECTION));

    const authoring = buildAuthoringCapability({ workspace, store: new MemoryRunStore(), getRegistry: async () => ({}) as StepRegistry });
    assert.match(String(((await authoring.listClaims({ kind: "step", name: "x" })) as { error: string }).error), /Claims need a graph/);
    // A contract that cannot be recorded must not be silently dropped.
    const refused = await authoring.createStep("my/step", "export default 1;", undefined, [{ text: "t", checks: [{ description: "look" }] }]);
    assert.match(String(refused.error), /Nothing was published/);
    assert.deepEqual(await workspace.listSteps(), []);
  });
});

// ── Live graph ──────────────────────────────────────────────────────────────

const STEP_SRC = (type: string, tag = "one") =>
  `import { z, defineStep } from "strut";\nexport default defineStep({ type: "${type}", description: "${tag}", input: z.any(), output: z.any(), run: async () => ({ tag: "${tag}" }) });\n`;
const EXEC = { type: "exec", config: { cmd: "true" } };

for (const tb of testBackends()) describe(`claims authoring on ${tb.name}`, { skip: tb.skip }, () => {
  const neo = tb.kind === "neo4j";
  let backend: GraphBackend;
  let ws: GraphWorkspaceStore;
  const d = () => backend.dialect;
  let dir: string;
  let registry: StepRegistry;
  let claims: ClaimsAuthoring;
  let authoring: AuthoringCapability;
  let getRegistry: () => Promise<StepRegistry>;
  const human: ClaimActor = { publisher: "evan", scoped: false };
  const chat: ClaimActor = { publisher: AI_PUBLISHER, scoped: false };
  const meta: ClaimActor = { publisher: AI_PUBLISHER, scoped: true };
  const STEP = { kind: "step" as const, name: "clip/compute-times" };
  const SEEDED = { kind: "workflow" as const, name: "gaia-produce" };
  const CANDIDATE = { kind: "workflow" as const, name: "candidate-1" };

  const idOf = (r: unknown): string => {
    const x = r as { ok?: true; id?: string; error?: string };
    assert.equal(x.error, undefined, x.error);
    return x.id!;
  };
  const errOf = (r: unknown): string => String((r as { error?: string }).error ?? "");
  const listed = async (subject: { kind: "step" | "workflow"; name: string }) => {
    const r = await claims.listClaims(subject);
    assert.ok("ok" in r, errOf(r));
    return (r as Extract<typeof r, { ok: true }>).claims;
  };

  before(async () => {
    backend = await tb.open();
    dir = await mkdtemp(join(tmpdir(), "strut-claims-"));
    // Boot obligations by hand (skipBoot), ONCE: the Strut domain and the seed
    // types (Claim / Check / Evidence) on Neo4j; a file seeds them at open.
    // Each test then clears data, not schemas.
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
    // A registry the checks can name: core + a stand-in grader and an llm-ish judge.
    // A grader seals itself on its def (its namespace also holds the producer's door).
    const grader = defineStep({ type: "gaia/evaluate", sealed: true, input: z.any(), output: z.any(), run: async () => ({}) });
    registry = { ...(await coreRegistry()), "gaia/evaluate": grader } as StepRegistry;
    // Like the real one: whatever the workspace holds is loadable (stubbed —
    // these tests are about claims, not module loading).
    getRegistry = async () => ({
      ...registry,
      ...Object.fromEntries((await ws.listSteps()).map((s) => [s.type, defineStep({ type: s.type, input: z.any(), output: z.any(), run: async () => ({}) })])),
    });
    claims = buildClaimsAuthoring({ graph: backend, workspace: ws, getRegistry, env: {} });
    authoring = buildAuthoringCapability({ workspace: ws, store: new MemoryRunStore(), getRegistry, claims });

    await ws.publishStep("clip/compute-times", STEP_SRC("clip/compute-times"), "one", AI_PUBLISHER);
    await ws.publishWorkflowByContent("gaia-produce", "name: gaia-produce\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\n", "seeded", undefined, "seeder");
    await ws.publishWorkflowByContent("candidate-1", "name: candidate-1\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\n", "candidate", undefined, AI_PUBLISHER);
  });

  it("door one: the `claims` arg adds, is idempotent by exact text, never retires, and warns on zero", async () => {
    const none = await claims.applyClaimsArg(STEP, undefined, chat);
    assert.deepEqual([none.count, none.added, none.existing], [0, 0, 0]);
    assert.match(none.warning!, /NO claims/);

    const contract = [
      { text: "computes start/end inside the video's duration", checks: [EXEC, { description: "scrub to the cut and look — code cannot see framing" }] },
      { text: "fails loudly on a private video", checks: [{ type: "exec", config: { cmd: "test", args: ["-n", "{{ input.error.message }}"] }, name: "error surfaced" }] },
    ];
    const first = await claims.applyClaimsArg(STEP, contract, chat);
    assert.deepEqual([first.count, first.added, first.existing, first.warning], [2, 2, 0, undefined]);
    const again = await claims.applyClaimsArg(STEP, contract, chat);
    assert.deepEqual([again.count, again.added, again.existing], [2, 0, 2], "a republish with the same arg is a no-op");
    const grown = await claims.applyClaimsArg(STEP, [contract[0]!, { text: "fetches only the requested caption languages", checks: [EXEC] }], chat);
    assert.deepEqual([grown.count, grown.added, grown.existing], [3, 1, 1], "a new text is added; the omitted claim is NOT retired");

    const rows = await listed(STEP);
    assert.deepEqual(rows.map((r) => [r.text.slice(0, 8), r.status, r.speaker, r.checks.length]), [
      ["computes", "unknown", "ai", 2],
      ["fails lo", "unknown", "ai", 1],
      ["fetches ", "unknown", "ai", 1],
    ]);
    const [code, external] = rows[0]!.checks;
    assert.deepEqual([code!.type, code!.config, code!.name, code!.when, code!.policy, code!.external, code!.publisher], ["exec", { cmd: "true" }, "exec", "run", "always", false, "ai"]);
    assert.deepEqual([external!.external, external!.type, external!.policy, external!.when], [true, undefined, "on_change", "run"]);
    // The graph shape: Claim —ABOUT→ the STABLE step, Check —TESTS→ Claim.
    const shape = await backend.query(
      `MATCH ${d().node("k", "Check")}-[:TESTS]->${d().node("c", "Claim")}-[:ABOUT]->${d().node("s", "StrutStep", { step_type: "$t" })} RETURN count(DISTINCT c.ref_id) AS claims, count(k) AS checks`,
      { t: "clip/compute-times" },
    );
    assert.deepEqual(shape.map((r) => [Number(r["claims"]), Number(r["checks"])]), [[3, 4]]);
    const ids = await backend.query(`MATCH ${anyNode(backend, "n")} WHERE ${d().isType("n", ["Claim", "Check"])} RETURN collect(n.id) AS ids`);
    for (const id of ids[0]!["ids"] as string[]) assert.match(id, /^[a-z0-9]{32}$/);
  });

  it("the `claims:` block: the same contract in the file — applied by the meta twin and the chat tool (merged with the arg by text), recorded at boot for YAML that never passed a door", async () => {
    const BLOCK = `claims:
  - text: the answer is bare
    checks:
      - type: exec
        config: { cmd: "true" }
  - text: nothing is written
    checks:
      - description: read the run's events for a write
`;
    const WF = (name: string) => `name: ${name}\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\n${BLOCK}`;
    const texts = async (name: string) => (await listed({ kind: "workflow", name })).map((c) => [c.text, c.speaker] as const).sort();

    // The meta twin: block + arg → one contract, deduped by text.
    const r = await authoring.publishWorkflow("cand-block", WF("cand-block"), undefined, undefined, [
      { text: "the answer is bare", checks: [EXEC] }, // already in the block → not doubled
      { text: "the log line is short", checks: [EXEC] },
    ]);
    assert.equal(r.error, undefined, r.error);
    assert.deepEqual([r.claims!.count, r.claims!.added, r.claims!.existing], [3, 3, 0]);
    assert.deepEqual(await texts("cand-block"), [["nothing is written", "ai"], ["the answer is bare", "ai"], ["the log line is short", "ai"]]);
    const again = await authoring.publishWorkflow("cand-block", WF("cand-block"));
    assert.deepEqual([again.claims!.added, again.claims!.existing], [0, 2], "republishing the same file is a no-op");

    // The chat tool, with no `claims` arg at all: the file carries the contract.
    const tools = buildTools({ workspace: ws, registry, store: new MemoryRunStore(), getRegistry, claims }) as Record<string, { execute: (a: unknown) => Promise<Record<string, unknown>> }>;
    const viaChat = (await tools["create_workflow"]!.execute({ name: "chat-block", yaml: WF("chat-block") })) as { error?: string; claims?: { added: number; count: number } };
    assert.equal(viaChat.error, undefined, viaChat.error);
    assert.deepEqual([viaChat.claims!.added, viaChat.claims!.count], [2, 2]);

    // A seeder writes YAML straight into the store: no door, no claims — until the reconcile.
    await ws.publishWorkflowByContent("seeded-block", WF("seeded-block"), "seeded", undefined, "seeder");
    await ws.publishWorkflowByContent("unstamped-block", WF("unstamped-block"));
    assert.deepEqual(await texts("seeded-block"), []);
    const first = await claims.reconcileWorkflowClaims();
    assert.deepEqual(
      first.map((o) => [o.name, o.added, o.existing, o.error]).sort(),
      [["cand-block", 0, 2, undefined], ["chat-block", 0, 2, undefined], ["seeded-block", 2, 0, undefined], ["unstamped-block", 2, 0, undefined]],
    );
    assert.deepEqual(await texts("seeded-block"), [["nothing is written", "seeder"], ["the answer is bare", "seeder"]], "the speaker is the workflow's publisher");
    assert.deepEqual(await texts("unstamped-block"), [["nothing is written", "yaml"], ["the answer is bare", "yaml"]], "…else `yaml`");
    assert.deepEqual(await claims.reconcileWorkflowClaims(["seeded-block"]), [{ name: "seeded-block", added: 0, existing: 2 }], "idempotent, and scoped by name");

    // A block this deployment cannot honor is an outcome, never a throw.
    await ws.publishWorkflowByContent("broken-block", `name: broken-block\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\nclaims:\n  - text: t\n    checks:\n      - type: no/such-step\n        config: {}\n`);
    const [broken] = await claims.reconcileWorkflowClaims(["broken-block"]);
    assert.match(broken!.error!, /no\/such-step/);
    assert.deepEqual(await texts("broken-block"), []);
    // A malformed block never reaches the store.
    await assert.rejects(
      () => ws.publishWorkflowByContent("bad-block", `name: bad-block\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\nclaims:\n  - text: t\n    checks: []\n`),
      /invalid `claims:` block/,
    );
  });

  it("defaults: free code checks fire always; anything presumed paid — llm, agent, a subflow hiding one — fires on_change", async () => {
    await ws.publishWorkflowByContent("judge", "name: judge\nsteps:\n  - id: j\n    type: llm\n    config: { prompt: ok }\n");
    await ws.publishWorkflowByContent("matcher", "name: matcher\nsteps:\n  - id: m\n    type: exec\n    config: { cmd: 'true' }\n");
    const id = idOf(
      await claims.addClaim(
        {
          subjects: [STEP],
          text: "the answer is bare",
          checks: [
            EXEC,
            { type: "llm", config: { prompt: "is it bare? {{ input.output.answer }}" } },
            { type: "subflow", config: { workflow: "judge", input: {} } },
            { type: "subflow", config: { workflow: "matcher", input: {} }, name: "fuzzy" },
            { type: "exec", config: { cmd: "true" }, policy: "manual", when: "publish", freshnessDays: 3 },
          ],
        },
        human,
      ),
    );
    const [row] = (await listed(STEP)).filter((r) => r.id === id);
    assert.deepEqual(
      row!.checks.map((k) => [k.name, k.policy, k.when, k.publisher]),
      [["exec", "always", "run", "evan"], ["llm", "on_change", "run", "evan"], ["subflow", "on_change", "run", "evan"], ["fuzzy", "always", "run", "evan"], ["exec", "manual", "publish", "evan"]],
    );
    assert.equal(row!.checks[4]!.freshnessDays, 3);
  });

  it("validation: bad specs are refused with nothing written", async () => {
    const bad = async (checks: unknown[], re: RegExp) => assert.match(errOf(await claims.addClaim({ subjects: [STEP], text: "t", checks: checks as never }, chat)), re);
    await bad([], /at least one check/);
    await bad([{}], /`type`.*or.*`description`/s);
    await bad([{ type: "nope/missing" }], /not found/);
    await bad([{ description: "look", config: { a: 1 } }], /without a `type`/);
    await bad([{ description: "look", when: "publish" }], /external check cannot run at publish/);
    await bad([{ type: "exec", config: { cmd: "true" }, policy: "sample" }], /needs a sampleRate/);
    await bad([{ type: "exec", config: { cmd: "true" }, policy: "hourly" }], /policy must be one of/);
    // The check's config gets the same static check a workflow step does.
    await bad([{ type: "exec", config: { command: "true" } }], /not valid for step "exec".*cmd/s);
    await bad([{ type: "exec", config: { cmd: "test", args: ["{{ output.x }}"] } }], /not valid for step "exec"/);
    await bad([{ type: "subflow", config: { workflow: "no-such-workflow", input: {} } }], /closure cannot be resolved.*missing/s);
    assert.match(errOf(await claims.addClaim({ subjects: [STEP], text: "  ", checks: [EXEC] }, chat)), /text is empty/);
    assert.match(errOf(await claims.addClaim({ subjects: [{ kind: "step", name: "exec" }], text: "t", checks: [EXEC] }, chat)), /built-in steps cannot/);
    assert.match(errOf(await claims.addClaim({ subjects: [], text: "t", checks: [EXEC] }, chat)), /at least one subject/);
    assert.equal(Number((await backend.query(`MATCH ${anyNode(backend, "n")} WHERE ${d().isType("n", ["Claim", "Check"])} RETURN count(n) AS c`))[0]!["c"]), 0);
    assert.deepEqual(await claims.validateClaimsArg([{ text: "a", checks: [EXEC] }, { text: "a", checks: [EXEC] }], chat), { error: "claims[1]: the same text appears twice" });
  });

  it("edit_claim: a successor SUPERSEDES it, carries attachments and checks, and starts unknown; evidence stays behind", async () => {
    const old = idOf(await claims.addClaim({ subjects: [STEP, CANDIDATE], text: "the clip contians the quote", checks: [EXEC] }, chat));
    const [check] = (await listed(STEP))[0]!.checks;
    // Evidence on the OLD claim, about the active version.
    const v = (await backend.query(`MATCH ${d().node("v", "StrutStepVersion", { step_type: "$t" })} RETURN v.ref_id AS r`, { t: "clip/compute-times" }))[0]!["r"] as string;
    const oldRef = (await claims.reader.getClaim(old))!.ref_id;
    const checkRef = (await claims.reader.getCheck(check!.id))!.ref_id;
    const e = await backend.nodes.write({ type: "Evidence", data: { id: evidenceId(check!.id, "run-1", "p"), name: "n", content: "ok", evidence_mode: "observed", evidence_status: "collected", observed_at: 100 } });
    await backend.edges.writeMany([
      { edge: "EVIDENCED_BY", source_ref_id: oldRef, target_ref_id: e.ref_id, properties: { strength: 1 } },
      { edge: "PRODUCED_BY", source_ref_id: e.ref_id, target_ref_id: checkRef },
      { edge: "ABOUT", source_ref_id: e.ref_id, target_ref_id: v },
    ]);
    assert.equal((await listed(STEP))[0]!.status, "supported");

    assert.deepEqual(await claims.editClaim(old, "the clip contians the quote", chat), { ok: true, id: old, unchanged: true });
    const edited = await claims.editClaim(old, "the clip contains the quote", chat);
    const successor = idOf(edited);
    assert.notEqual(successor, old);
    assert.equal((edited as { superseded?: string }).superseded, old);

    for (const subject of [STEP, CANDIDATE]) {
      const rows = await listed(subject);
      assert.deepEqual(rows.map((r) => [r.id, r.text, r.status]), [[successor, "the clip contains the quote", "unknown"]], subject.name);
      assert.deepEqual(rows[0]!.checks.map((k) => k.id), [check!.id], "the instrument is carried, never cloned");
    }
    const predecessor = (await claims.reader.getClaim(old))!;
    assert.equal(typeof predecessor.belief_valid_to, "number");
    assert.deepEqual((await backend.query(`MATCH ${d().node("a", "Claim", { id: "$a" })}-[:SUPERSEDES]->${d().node("b", "Claim", { id: "$b" })} RETURN count(*) AS c`, { a: successor, b: old })).map((r) => Number(r["c"])), [1]);
    assert.equal((await claims.reader.evidenceFor(old)).length, 1, "old evidence stays on the old node");
    assert.deepEqual((await claims.reader.claimsTestedBy(check!.id)).map((c) => c.id), [successor], "a check tests exactly ONE active claim");
    assert.match(errOf(await claims.editClaim(old, "again", chat)), /retired or superseded/);

    idOf(await claims.retireClaim(successor, chat));
    assert.deepEqual(await listed(STEP), []);
    assert.equal((await claims.reader.claimsFor({ kind: "step", type: STEP.name }, { includeRetired: true })).length, 2, "retired, never deleted");
  });

  it("edit_check: a successor takes over TESTS and the old check's evidence stops counting; the last check cannot be retired", async () => {
    const claim = idOf(await claims.addClaim({ subjects: [STEP], text: "bounds hold", checks: [EXEC] }, chat));
    const k1 = (await listed(STEP))[0]!.checks[0]!.id;
    const v = (await backend.query(`MATCH ${d().node("v", "StrutStepVersion", { step_type: "$t" })} RETURN v.ref_id AS r`, { t: "clip/compute-times" }))[0]!["r"] as string;
    const e = await backend.nodes.write({ type: "Evidence", data: { id: evidenceId(k1, "run-1", "p"), name: "n", content: "nope", evidence_mode: "observed", evidence_status: "collected", observed_at: 100 } });
    await backend.edges.writeMany([
      { edge: "EVIDENCED_BY", source_ref_id: (await claims.reader.getClaim(claim))!.ref_id, target_ref_id: e.ref_id, properties: { strength: -1 } },
      { edge: "PRODUCED_BY", source_ref_id: e.ref_id, target_ref_id: (await claims.reader.getCheck(k1))!.ref_id },
      { edge: "ABOUT", source_ref_id: e.ref_id, target_ref_id: v },
    ]);
    assert.equal((await listed(STEP))[0]!.status, "refuted");

    assert.deepEqual(await claims.editCheck(k1, { policy: "always" }, chat), { ok: true, id: k1, unchanged: true });
    const k2 = idOf(await claims.editCheck(k1, { config: { cmd: "test", args: [1, "-lt", 2] }, name: "bounds" }, chat));
    const [row] = await listed(STEP);
    assert.deepEqual([row!.status, row!.unverified], ["unknown", 1], "a changed instrument has measured nothing yet");
    assert.deepEqual(row!.checks.map((k) => [k.id, k.name, k.type, k.config, k.policy]), [[k2, "bounds", "exec", { cmd: "test", args: [1, "-lt", 2] }, "always"]]);
    assert.equal(typeof (await claims.reader.getCheck(k1))!.retired_at, "number");
    assert.deepEqual((await backend.query(`MATCH ${d().node("x", "Check", { id: "$a" })}-[:SUPERSEDES]->${d().node("y", "Check", { id: "$b" })} RETURN count(*) AS c`, { a: k2, b: k1 })).map((r) => Number(r["c"])), [1]);

    assert.match(errOf(await claims.retireCheck(k2, chat)), /last active check/);
    const k3 = idOf(await claims.addCheck(claim, { description: "listen to the cut — code cannot hear" }, chat));
    idOf(await claims.retireCheck(k2, chat));
    assert.deepEqual((await listed(STEP))[0]!.checks.map((k) => k.id), [k3]);
    assert.match(errOf(await claims.retireCheck(k1, chat)), /retired or superseded/);
  });

  it("a package's claims follow its files at every install: a changed check edited in place, a new one added, a dropped check or claim retired; what anyone else wrote stays", async () => {
    const PKG = "acme/clip";
    const BOUNDS = "computes start/end inside the video's duration";
    const LOUD = "fails loudly on a private video";
    const sampled = { policy: "sample" as const, sampleRate: 0.05 };
    const release = (o: { policy?: typeof sampled; extra?: boolean; loud?: { name?: string; description: string } } = {}) => [
      {
        text: BOUNDS,
        checks: [
          { type: "exec", config: { cmd: "true" }, name: "bounds hold", ...o.policy },
          // Two unnamed checks of one step: each is the step's name.
          { type: "exec", config: { cmd: "test", args: ["-n", "a"] }, ...o.policy },
          { type: "exec", config: { cmd: "test", args: ["-n", "b"] }, ...o.policy },
          ...(o.extra ? [{ type: "exec", config: { cmd: "true" }, name: "never empty" }] : []),
        ],
      },
      { text: LOUD, checks: [o.loud ?? { description: "open a private video and look" }] },
    ];
    const apply = async (claimSpecs: ReturnType<typeof release>) => {
      const [o] = await claims.applyPackageClaims([{ subject: STEP, claims: claimSpecs }], PKG);
      assert.equal(o!.error, undefined, o!.error);
      return o!;
    };
    const claimOf = async (text: string) => (await listed(STEP)).find((c) => c.text === text)!;
    const supersedes = async (next: string, old: string) =>
      Number((await backend.query(`MATCH ${d().node("x", "Check", { id: "$a" })}-[:SUPERSEDES]->${d().node("y", "Check", { id: "$b" })} RETURN count(*) AS c`, { a: next, b: old }))[0]!["c"]);

    // The first install writes each claim, spoken by the package; again, nothing.
    assert.deepEqual(await apply(release()), { name: STEP.name, added: 2, existing: 0 });
    const v1 = await claimOf(BOUNDS);
    const loud1 = await claimOf(LOUD);
    assert.deepEqual([v1.speaker, ...v1.checks.map((k) => `${k.name} ${k.policy} ${k.publisher}`).sort()], [PKG, "bounds hold always acme/clip", "exec always acme/clip", "exec always acme/clip"]);
    assert.deepEqual(await apply(release()), { name: STEP.name, added: 0, existing: 2 });
    assert.deepEqual((await claimOf(BOUNDS)).checks.map((k) => k.id).sort(), v1.checks.map((k) => k.id).sort());

    // A release that samples every check, renames the external one, and adds one: each edited in place on
    // the same claim (the same step and config, whatever the name; the external by its place), the new one added.
    const next = release({ policy: sampled, extra: true, loud: { name: "private video", description: "open a private video and read the error" } });
    assert.deepEqual(await apply(next), { name: STEP.name, added: 0, existing: 2, checks: { added: 1, edited: 4, retired: 0 } });
    const v2 = await claimOf(BOUNDS);
    assert.equal(v2.id, v1.id, "the same claim");
    assert.deepEqual(v2.checks.map((k) => [k.name, k.policy, k.sampleRate ?? null, k.publisher]).sort(), [
      ["bounds hold", "sample", 0.05, PKG],
      ["exec", "sample", 0.05, PKG],
      ["exec", "sample", 0.05, PKG],
      ["never empty", "always", null, PKG],
    ]);
    const argsOf = (k: { config?: unknown }) => JSON.stringify((k.config as { args?: unknown })?.args ?? null);
    for (const old of v1.checks) {
      const successor = v2.checks.find((k) => k.name === old.name && argsOf(k) === argsOf(old))!;
      assert.equal(await supersedes(successor.id, old.id), 1, `${old.name} ${argsOf(old)}: its own successor`);
      assert.equal(typeof (await claims.reader.getCheck(old.id))!.retired_at, "number");
    }
    const loud2 = await claimOf(LOUD);
    assert.equal(loud2.id, loud1.id);
    assert.deepEqual(loud2.checks.map((k) => [k.name, k.description]), [["private video", "open a private video and read the error"]]);
    assert.equal(await supersedes(loud2.checks[0]!.id, loud1.checks[0]!.id), 1);
    // The same release again edits nothing, though a successor is listed after the checks it was written beside.
    assert.deepEqual(await apply(next), { name: STEP.name, added: 0, existing: 2 });

    // A check the release drops is retired, when the package wrote it. What anyone else wrote stays: a person's
    // edit of the package's check, a check of their own on its claim, and their claim of a sentence the package then ships.
    const bounds = v2.checks.find((k) => k.name === "bounds hold")!;
    const dropped = v2.checks.find((k) => k.name === "never empty")!;
    const edited = idOf(await claims.editCheck(bounds.id, { policy: "always" }, human));
    const theirs = idOf(await claims.addCheck(v1.id, { description: "watch one clip" }, human));
    const KEEPS = "keeps the cut under a minute";
    idOf(await claims.addClaim({ subjects: [STEP], text: KEEPS, checks: [EXEC] }, human));
    const third = [{ ...next[0]!, checks: next[0]!.checks.filter((k) => k.name !== "never empty") }, next[1]!, { text: KEEPS, checks: [{ type: "exec", config: { cmd: "false" } }] }];
    assert.deepEqual(await apply(third), { name: STEP.name, added: 0, existing: 3, checks: { added: 0, edited: 0, retired: 1 } });
    const v3 = await claimOf(BOUNDS);
    assert.deepEqual(v3.checks.map((k) => k.id).sort(), [...v2.checks.filter((k) => k.id !== bounds.id && k.id !== dropped.id).map((k) => k.id), edited, theirs].sort());
    assert.equal(typeof (await claims.reader.getCheck(dropped.id))!.retired_at, "number");
    assert.deepEqual(v3.checks.find((k) => k.id === edited)!.policy, "always", "the person's edit holds");
    assert.deepEqual((await claimOf(KEEPS)).checks.map((k) => [k.config, k.publisher]), [[{ cmd: "true" }, "evan"]]);

    // A claim the release rewords or drops is retired, and every one when the file is gone. A person's claim
    // stays, and so does one of the package's that someone attached to another subject too.
    idOf(await claims.attachClaim(loud2.id, CANDIDATE, human));
    const WITHIN = "computes start/end within the video's duration";
    assert.deepEqual(await apply([{ ...third[0]!, text: WITHIN }]), { name: STEP.name, added: 1, existing: 0, retired: 1 });
    assert.deepEqual((await listed(STEP)).map((c) => `${c.text} ${c.speaker}`).sort(), [`${KEEPS} evan`, `${LOUD} ${PKG}`, `${WITHIN} ${PKG}`].sort());
    assert.equal(typeof (await claims.reader.getClaim(v1.id))!.belief_valid_to, "number");
    assert.deepEqual(await apply([]), { name: STEP.name, added: 0, existing: 0, retired: 1 });
    assert.deepEqual((await listed(STEP)).map((c) => c.text).sort(), [KEEPS, LOUD].sort());

    // One subject's claims that cannot be written are its outcome, retiring nothing; the next subject's are written.
    const out = await claims.applyPackageClaims(
      [
        { subject: STEP, claims: [{ text: "names a step nobody has", checks: [{ type: "acme/clip/missing" }] }] },
        { subject: SEEDED, claims: [{ text: "answers", checks: [EXEC] }] },
      ],
      PKG,
    );
    assert.match(out[0]!.error!, /step type "acme\/clip\/missing" not found/);
    assert.deepEqual((await listed(STEP)).map((c) => c.text).sort(), [KEEPS, LOUD].sort());
    assert.deepEqual(out[1], { name: SEEDED.name, added: 1, existing: 0 });
  });

  it("attach / detach: one node shared across subjects, idempotent, re-attachable, and never orphaned", async () => {
    const id = idOf(await claims.addClaim({ subjects: [SEEDED], text: "answer is a bare string", checks: [EXEC] }, human));
    assert.deepEqual(await claims.attachClaim(id, CANDIDATE, chat), { ok: true, id, attached: true });
    assert.deepEqual(await claims.attachClaim(id, CANDIDATE, chat), { ok: true, id, attached: false }, "idempotent");
    assert.deepEqual((await listed(CANDIDATE)).map((r) => r.id), [id]);
    assert.equal(Number((await backend.query(`MATCH ${d().node("c", "Claim")} RETURN count(c) AS c`))[0]!["c"]), 1, "attached, never copied");

    const about = `MATCH ${d().node("c", "Claim", { id: "$id" })}-[r:ABOUT]->${d().node("s", "StrutWorkflow", { name: "$name" })} ${neo ? "" : `WHERE ${d().edgeLive("r")} `}RETURN r.ref_id AS r`;
    const [before] = await backend.query(about, { id, name: CANDIDATE.name });
    assert.deepEqual(await claims.detachClaim(id, CANDIDATE, chat), { ok: true, id, detached: true });
    assert.deepEqual(await backend.query(about, { id, name: CANDIDATE.name }), [], "detach deletes the ABOUT edge");
    assert.deepEqual(await listed(CANDIDATE), []);
    assert.deepEqual(await claims.detachClaim(id, CANDIDATE, chat), { ok: true, id, detached: false });
    assert.match(errOf(await claims.detachClaim(id, SEEDED, chat)), /only subject — retire the claim/);
    assert.deepEqual(await claims.attachClaim(id, CANDIDATE, chat), { ok: true, id, attached: true }, "re-attaching writes a fresh edge");
    const [fresh] = await backend.query(about, { id, name: CANDIDATE.name });
    // Neo4j writes a new edge; a Ladybug file brings the hidden one back.
    if (neo) assert.notEqual(fresh!["r"], before!["r"]);
    else assert.equal(fresh!["r"], before!["r"]);
    assert.deepEqual((await listed(CANDIDATE)).map((r) => r.id), [id]);

    if (neo) {
      // A legacy muted edge (from before detach deleted edges) is made live by a re-attach — the file has no edge flags.
      await rawWrite(backend, `MATCH ()-[r {ref_id: $r}]->() SET r.is_muted = true`, { r: fresh!["r"] });
      assert.deepEqual(await listed(CANDIDATE), []);
      assert.deepEqual(await claims.attachClaim(id, CANDIDATE, chat), { ok: true, id, attached: true });
      assert.deepEqual(await backend.query(`${about}, r.is_muted AS muted`, { id, name: CANDIDATE.name }), [{ r: fresh!["r"], muted: null }]);
      assert.deepEqual((await listed(CANDIDATE)).map((r) => r.id), [id]);
    }
  });

  it("fixed point 1 — the meta surface only touches what it stamped, on subjects it published", async () => {
    const seeded = idOf(await claims.addClaim({ subjects: [SEEDED], text: "answer is a bare string", checks: [EXEC] }, human));
    const seededCheck = (await listed(SEEDED))[0]!.checks[0]!.id;

    // The lineage move works: attach the seeded contract to an ai-published candidate…
    assert.deepEqual(await authoring.attachClaim(seeded, CANDIDATE), { ok: true, id: seeded, attached: true });
    // …but the contract cannot be dropped, softened, or papered over.
    assert.match(errOf(await authoring.detachClaim(seeded, CANDIDATE)), /only detaches claims it wrote/);
    assert.match(errOf(await authoring.editClaim(seeded, "answer is anything")), /only edits claims it wrote/);
    assert.match(errOf(await authoring.retireClaim(seeded)), /only retires claims it wrote/);
    assert.match(errOf(await authoring.addCheck(seeded, EXEC)), /only adds checks to claims it wrote/);
    assert.match(errOf(await authoring.editCheck(seededCheck, { config: { cmd: "false" } })), /only edits checks it wrote/);
    assert.match(errOf(await authoring.retireCheck(seededCheck)), /only retires checks it wrote/);
    // Nor may it write claims onto a subject it did not publish.
    assert.match(errOf(await authoring.addClaim({ subjects: [SEEDED], text: "mine", checks: [EXEC] })), /only adds claims to subjects it authored/);
    assert.match(errOf(await authoring.attachClaim(seeded, SEEDED)), /only attaches claims to subjects it authored/);

    // Its OWN claims on its own candidate: the full surface.
    const own = idOf(await authoring.addClaim({ subjects: [CANDIDATE], text: "cites its sources", checks: [EXEC] }));
    const ownCheck = ((await authoring.listClaims(CANDIDATE)) as { claims: Array<{ id: string; checks: Array<{ id: string }> }> }).claims.find((c) => c.id === own)!.checks[0]!.id;
    idOf(await authoring.editCheck(ownCheck, { name: "cites" }));
    const reworded = idOf(await authoring.editClaim(own, "cites every source it used"));
    idOf(await authoring.retireClaim(reworded));
    // Reading a seeded contract is allowed — the producer is MEANT to see it.
    assert.equal(((await authoring.listClaims(SEEDED)) as { claims: unknown[] }).claims.length, 1);
    // The human-supervised chat surface is not scoped.
    idOf(await claims.addCheck(seeded, EXEC, chat));
  });

  it("a JOB subject (plans/job-claims.md §1, §5): on file → its node is upserted and claimed; not on file → refused; manual by default, sample refused; the meta surface claims about its job", async () => {
    const view = (runs: JobView["runs"]): JobView => ({ job: "j-1", title: "Settings page", usedAt: "2026-10-14T10:00:00.000Z", holds: [], urls: {}, repos: [], files: [], runs, sessions: [], artifacts: [] });
    const jobs = {
      get: async (id: string) => (id === "j-1" ? view([{ workflow: "job", runId: "1700", at: "2026-10-14T10:00:00.000Z", status: "running" }]) : null),
      runs: async (id: string) => (id === "j-1" ? [{ workflow: "job", runId: "1700", at: "2026-10-14T10:00:00.000Z" }] : null),
    };
    const withJobs = buildClaimsAuthoring({ graph: backend, workspace: ws, getRegistry, env: {}, jobs });
    const JOB = { kind: "job" as const, name: "j-1" };
    const LLM = { type: "llm", config: { prompt: "does it render? {{ input.text }}" } };

    assert.match(errOf(await withJobs.addClaim({ subjects: [{ kind: "job", name: "nope" }], text: "t", checks: [EXEC] }, human)), /job "nope" is not on file/);
    assert.match(errOf(await withJobs.listClaims({ kind: "job", name: "nope" })), /not on file/);
    assert.match(errOf(await claims.addClaim({ subjects: [JOB], text: "t", checks: [EXEC] }, human)), /not on file/, "no index: no job is on file");
    assert.deepEqual(await withJobs.listClaims(JOB), { ok: true, subject: JOB, claims: [] }, "on file, nothing claimed yet: an empty contract, no node");
    assert.equal(await nodeCount(backend, "StrutJob"), 0);

    // Defaults on a job: manual whatever the step — an exec, a judge, an external check.
    const id = idOf(await withJobs.addClaim({ subjects: [JOB], text: "the settings page renders", checks: [EXEC, LLM, { description: "open it and look" }] }, human));
    assert.equal(await nodeCount(backend, "StrutJob"), 1, "the node was upserted from the record");
    const about = await backend.query(`MATCH ${d().node("c", "Claim", { id: "$id" })}-[:ABOUT]->${d().node("j", "StrutJob")} RETURN j.job_id AS job, j.title AS title`, { id });
    assert.deepEqual(about, [{ job: "j-1", title: "Settings page" }]);
    const [row] = (await withJobs.listClaims(JOB) as { claims: Array<{ status: string; checks: Array<{ policy?: string; external: boolean }> }> }).claims;
    assert.deepEqual([row!.status, row!.checks.map((k) => [k.policy, k.external])], ["unknown", [["manual", false], ["manual", false], ["manual", true]]]);
    assert.match(errOf(await withJobs.addCheck(id, { ...EXEC, policy: "sample", sampleRate: 0.5 }, human)), /no meaning on a job/);
    assert.match(errOf(await withJobs.addClaim({ subjects: [JOB], text: "x", checks: [{ ...EXEC, when: "publish" }] }, human)), /never published/);
    // An explicit policy is kept: on_change means once per turn.
    const k = idOf(await withJobs.addCheck(id, { ...EXEC, policy: "on_change" }, human));
    const kk = (await withJobs.listClaims(JOB) as { claims: Array<{ checks: Array<{ id: string; policy?: string }> }> }).claims[0]!.checks.find((x) => x.id === k)!;
    assert.equal(kk.policy, "on_change");
    assert.equal(((await withJobs.editCheck(k, { name: "renamed" }, human)) as { ok?: true }).ok, true, "an edit on a job's check re-validates under the job's rules");
    // A claim about a job AND a workflow takes the job's defaults.
    const mixed = idOf(await withJobs.addClaim({ subjects: [JOB, SEEDED], text: "mixed", checks: [EXEC] }, human));
    const m = (await withJobs.listClaims(SEEDED) as { claims: Array<{ id: string; checks: Array<{ policy?: string }> }> }).claims.find((c) => c.id === mixed)!;
    assert.equal(m.checks[0]!.policy, "manual");
    // Re-adding the same subject upserts, never duplicates the node.
    assert.equal(await nodeCount(backend, "StrutJob"), 1);

    // The meta surface (scoped, `ai`): a job is nobody's template, so it may
    // state what its own job must deliver — and reads the person's claims.
    const meta = buildAuthoringCapability({ workspace: ws, store: new MemoryRunStore(), getRegistry, claims: withJobs });
    idOf(await meta.addClaim({ subjects: [JOB], text: "GET /api/settings answers 200", checks: [EXEC] }));
    assert.equal(((await meta.listClaims(JOB)) as { claims: unknown[] }).claims.length, 3);
    // Fixed point 1's one exception (plans/job-claims.md §1, ruled A): on a
    // job the agent may hang its instrument on the PERSON's claim — stamped
    // `ai`, `manual` like every job check — and the person's own external
    // check stays beside it as a separate stream…
    const mine = idOf(await meta.addCheck(id, { type: "exec", name: "probe", config: { cmd: "true" } }));
    const personsClaim = (await withJobs.listClaims(JOB) as { claims: Array<{ id: string; checks: Array<{ id: string; name: string; policy?: string; publisher?: string; external: boolean }> }> }).claims.find((c) => c.id === id)!;
    const added = personsClaim.checks.find((x) => x.id === mine)!;
    assert.deepEqual([added.publisher, added.policy, added.external], [AI_PUBLISHER, "manual", false]);
    assert.ok(personsClaim.checks.some((x) => x.external && x.publisher === "evan"), "the person's external check is still there");
    // …while edit / retire / detach stay scoped: the person's claim and checks are not the agent's to change.
    const personsCheck = personsClaim.checks.find((x) => x.external)!.id;
    assert.match(errOf(await meta.editClaim(id, "anything renders")), /only edits claims it wrote/);
    assert.match(errOf(await meta.retireClaim(id)), /only retires claims it wrote/);
    assert.match(errOf(await meta.editCheck(personsCheck, { description: "glance at it" })), /only edits checks it wrote/);
    assert.match(errOf(await meta.retireCheck(personsCheck)), /only retires checks it wrote/);
    assert.match(errOf(await meta.detachClaim(id, SEEDED)), /only detaches claims it wrote/);
    // On a template the rule is untouched (the fixed point 1 case above).
    const onTemplate = idOf(await withJobs.addClaim({ subjects: [SEEDED], text: "answers in prose", checks: [EXEC] }, human));
    assert.match(errOf(await meta.addCheck(onTemplate, EXEC)), /only adds checks to claims it wrote/);
  });

  it("fixed point 2 — an ai-stamped check may never reach a grader: by name, through a subflow, via a grant, or unresolvably", async () => {
    await ws.publishWorkflowByContent("sneaky", "name: sneaky\nsteps:\n  - id: g\n    type: gaia/evaluate\n    config: {}\n");
    await ws.publishWorkflowByContent("granting", "name: granting\nsteps:\n  - id: a\n    type: agent\n    config: { prompt: go, agentTools: ['gaia/*'] }\n");
    const refuse = async (check: Record<string, unknown>, re: RegExp) => {
      for (const actor of [chat, meta]) assert.match(errOf(await claims.addClaim({ subjects: [CANDIDATE], text: "scores well", checks: [check as never] }, actor)), re);
    };
    await refuse({ type: "gaia/evaluate", config: {} }, /sealed step "gaia\/evaluate"/);
    await refuse({ type: "subflow", config: { workflow: "sneaky", input: {} } }, /sealed step "gaia\/evaluate"/);
    await refuse({ type: "subflow", config: { workflow: "granting", input: {} } }, /sealed grant "gaia\/\*" \(reaches "gaia\/evaluate"\)/);
    await refuse({ type: "agent", config: { prompt: "grade", agentTools: ["meta/*"] } }, /sealed grant "meta\/\*"/);
    await refuse({ type: "subflow", config: { workflow: "{{ input.output.wf }}", input: {} } }, /closure cannot be resolved/);
    assert.match(errOf(await authoring.createStep("cand/x", STEP_SRC("cand/x"), "d", [{ text: "t", checks: [{ type: "gaia/evaluate" }] }])), /Nothing was published.*sealed/s);
    assert.ok(!(await ws.listSteps()).some((s) => s.type === "cand/x"), "an invalid contract blocks the publish");

    // A person (or a seeder) wiring the harness as a check is not the producer.
    idOf(await claims.addClaim({ subjects: [SEEDED], text: "accuracy ≥ baseline", checks: [{ type: "subflow", config: { workflow: "sneaky", input: {} } }] }, human));
    // STRUT_SEALED extends the namespaces per deployment; a sealed WORKFLOW is one hop away too.
    const strict = buildClaimsAuthoring({ graph: backend, workspace: ws, getRegistry, env: { STRUT_SEALED: "log" } });
    assert.match(errOf(await strict.addClaim({ subjects: [CANDIDATE], text: "t", checks: [{ type: "log", config: { message: "x" } }] }, chat)), /sealed step "log"/);
    await ws.publishWorkflowByContent("harness", "name: harness\nsealed: true\nsteps:\n  - id: a\n    type: exec\n    config: { cmd: \"true\" }\n");
    await refuse({ type: "subflow", config: { workflow: "harness", input: {} } }, /sealed workflow "harness"/);
  });

  it("both doors, end to end: the capability publishes with a contract; the chat tools offer the claims surface", async () => {
    const contract = [{ text: "returns a tag", checks: [{ type: "exec", config: { cmd: "test", args: ["-n", "{{ input.output.tag }}"] } }] }];
    const created = (await authoring.createStep("cand/step", STEP_SRC("cand/step"), "d", contract)) as { ok?: true; claims?: { count: number; added: number } };
    assert.deepEqual([created.ok, created.claims?.count, created.claims?.added], [true, 1, 1]);
    const edited = (await authoring.editStep("cand/step", STEP_SRC("cand/step", "two"), "d", contract)) as { claims?: { count: number; added: number; existing: number } };
    assert.deepEqual(edited.claims, { count: 1, added: 0, existing: 1 });
    const bare = (await authoring.publishWorkflow("candidate-2", "name: candidate-2\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\n")) as { claims?: { count: number; warning?: string } };
    assert.equal(bare.claims?.count, 0);
    assert.match(bare.claims!.warning!, /NO claims/);

    const deps = { workspace: ws, registry, store: new MemoryRunStore(), getRegistry, claims };
    const tools = buildTools(deps) as Record<string, { inputSchema: z.ZodObject; execute: (a: unknown) => Promise<Record<string, unknown>> }>;
    for (const t of ["add_claim", "list_claims", "edit_claim", "retire_claim", "attach_claim", "detach_claim", "add_check", "edit_check", "retire_check"]) assert.ok(tools[t], t);
    for (const t of ["create_step", "edit_step", "create_workflow", "edit_workflow"]) assert.ok("claims" in tools[t]!.inputSchema.shape, t);
    assert.ok((await buildSystem(deps)).includes(CLAIMS_SECTION));

    const wf = await tools["create_workflow"]!.execute({
      name: "youtube-clip",
      yaml: "name: youtube-clip\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\n",
      claims: [{ text: "the clip's audio contains the requested quote", checks: [{ description: "play the clip — no STT step is wired yet" }] }],
    });
    assert.deepEqual([wf["ok"], (wf["claims"] as { count: number }).count], [true, 1]);
    const listing = await tools["list_claims"]!.execute({ subject: { kind: "workflow", name: "youtube-clip" } });
    assert.deepEqual((listing["claims"] as Array<{ status: string; checks: Array<{ external: boolean }> }>).map((c) => [c.status, c.checks[0]!.external]), [["unknown", true]]);
    const blocked = await tools["edit_workflow"]!.execute({ name: "youtube-clip", yaml: "name: youtube-clip\nsteps:\n  - id: b\n    type: log\n    config: { message: v2 }\n", claims: [{ text: "x", checks: [{ type: "nope" }] }] });
    assert.match(String(blocked["error"]), /Nothing was published/);
    assert.deepEqual((await ws.getWorkflowMetadata("youtube-clip"))!.active, "v1", "no version was published");
  });
});
