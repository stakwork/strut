/**
 * ONE RULE, MANY INSTANCES (`node/set-claims`, `node/judge`, `node/vouch`,
 * `node/verdicts`; src/claims-authoring.ts `nodeClaimsCapability`,
 * src/verify.ts `judgeNode` / `vouchNode`): a package says what must hold
 * of a node that names a kind of thing it makes, strut checks each one it
 * makes against it, and the package reads the verdicts. The evidence is
 * about the kind and its source is the answer, a node. On both graph
 * engines.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildClaimsAuthoring, type ClaimListing, type ClaimsAuthoring } from "../claims-authoring.js";
import { createStrut, type Strut } from "../createStrut.js";
import type { GraphBackend } from "../graph/backend.js";
import { seedStrutDomain } from "../graph/schema-seed.js";
import { seedConceptSchema, testBackends } from "../graph/test-util.js";
import { GraphWorkspaceStore } from "../graph/workspace-store.js";
import { runSingleStep } from "../run-step.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";

const step = (type: string, input: string, body: string) => `import { z, defineStep } from "strut";\nexport default defineStep({ type: ${JSON.stringify(type)}, input: ${input}, output: z.any(), async run(cfg, ctx) {${body}} });\n`;
/** One of strut's steps, called with the package step's own context: what a package's step does. */
const CALL = `const def = ctx.registry[cfg.step]; try { return { ok: await def.run(def.input.parse(cfg.config), ctx) }; } catch (e) { return { error: e.message }; }`;
const CALL_INPUT = "z.object({ step: z.string(), config: z.record(z.string(), z.any()) })";

/** A package that keeps kinds of writing and the answers to each. */
const DESK: Record<string, string> = {
  "strut.yaml": "package: acme/desk\nversion: 1.0.0\nprivate:\n  domains: [desk]\n",
  "graph/DeskKind.yaml": "domain: desk\nattributes: { name: string }\n",
  "graph/DeskAnswer.yaml": "domain: desk\nattributes: { name: string, kind: ?string }\n",
  "steps/call.ts": step("acme/desk/call", CALL_INPUT, CALL),
  // Its checks: what strut runs over one answer.
  "steps/long-enough.ts": step("acme/desk/long-enough", "z.object({ text: z.string(), min: z.number() })", `return { supports: cfg.text.length >= cfg.min, content: cfg.text.length + " characters, " + cfg.min + " asked" };`),
  "steps/who.ts": step("acme/desk/who", "z.object({ source: z.string() })", `return { supports: true, content: cfg.source + " ran for " + (ctx.principal ?? "nobody") };`),
  "steps/broken.ts": step("acme/desk/broken", "z.object({})", `return { verdict: "fine" };`),
};
/** Another package, which tries the desk's nodes. */
const NOSY: Record<string, string> = {
  "strut.yaml": "package: acme/nosy\nversion: 1.0.0\n",
  "graph/NosyThing.yaml": "attributes: { name: string }\n",
  "steps/call.ts": step("acme/nosy/call", CALL_INPUT, CALL),
};

async function writeTree(dir: string, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}

const OFF = {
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
  views: false,
  concepts: false,
  stt: false,
  tasksApp: false,
} as const;

describe("node/judge where claims are not kept", () => {
  let root = "";
  let strut: Strut | undefined;
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-node-judge-"));
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it("says so (a filesystem workspace)", async () => {
    strut = await createStrut({ workspace: new WorkspaceManager(join(root, "ws")), dataDir: join(root, "data"), store: new MemoryRunStore(), ...OFF });
    for (const [type, config] of [
      ["node/judge", { node: "DeskKind/essay", source: "DeskAnswer/a1" }],
      ["node/set-claims", { node: "DeskKind/essay", claims: [] }],
      ["node/verdicts", { source: "DeskAnswer/a1" }],
    ] as const) {
      const r = await runSingleStep(type, strut.getRegistry(), strut.services, { config, literalConfig: true });
      assert.match(r.error?.message ?? "", /node_claims_unavailable/);
    }
  });
});

for (const tb of testBackends()) {
  describe(`one rule, many instances (${tb.name})`, { skip: tb.skip }, () => {
    let graph: GraphBackend;
    let scratch = "";
    let strut: Strut;
    /** Strut's own authoring over the same graph: what plays a node's journeys. */
    let authoring: ClaimsAuthoring;
    /** A node's claims as strut's own listing reads them (`GET /claims`). */
    const listed = async (node: string): Promise<ClaimListing[]> => {
      const res = await strut.app.request(`/claims?kind=node&name=${encodeURIComponent(node)}`);
      assert.equal(res.status, 200, await res.clone().text());
      return ((await res.json()) as { claims: ClaimListing[] }).claims;
    };
    const KIND = "DeskKind/essay";
    const answer = (name: string) => `DeskAnswer/${name}`;
    /** The claims as `node/set-claims` left them. */
    let length = { id: "", check: "" };
    let reads = { id: "", check: "" };

    const install = async (files: Record<string, string>, name: string) => {
      const res = await strut.app.request("/packages/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ref: `file:${await writeTree(join(scratch, "src", name), files)}` }) });
      assert.equal(res.status, 201, await res.clone().text());
    };
    /** One of strut's steps called by a step of the package's own: for `who`, when someone is named. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const call = async (pkg: string, type: string, config: Record<string, unknown>, who?: string): Promise<{ ok?: any; error?: string }> => {
      const r = await runSingleStep(`acme/${pkg}/call`, strut.getRegistry(), strut.services, { config: { step: type, config }, literalConfig: true, ...(who ? { principal: who, actor: who } : {}) });
      assert.equal(r.error, undefined, r.error?.message);
      return r.output as { ok?: unknown; error?: string };
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ok = async (type: string, config: Record<string, unknown>, who?: string): Promise<any> => {
      const r = await call("desk", type, config, who);
      assert.equal(r.error, undefined, `${type}: ${r.error}`);
      return r.ok;
    };
    const refused = async (pkg: string, type: string, config: Record<string, unknown>, why: RegExp) => assert.match((await call(pkg, type, config)).error ?? "(answered)", why);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const verdicts = async (source: string): Promise<any[]> => (await ok("node/verdicts", { source })).verdicts;
    const make = async (pkg: string, type: string, name: string) => {
      const r = await call(pkg, "graph/create-node", { node_type: type, node_data: { name } });
      assert.equal(r.ok?.status, "Success", JSON.stringify(r));
    };
    const LENGTH = { text: "An essay is long enough to say something", checks: [{ type: "acme/desk/long-enough", config: { text: "{{ input.text }}", min: 20 } }] };
    const READS = { text: "An essay reads well to a person", checks: [{ name: "a reader", description: "Someone reads it: no step here can tell good prose" }] };

    before(async () => {
      graph = await tb.open();
      await tb.wipe(graph);
      if (graph.kind === "neo4j") await seedStrutDomain(graph);
      await seedConceptSchema(graph);
      graph.schemas.invalidate();
      scratch = await mkdtemp(join(tmpdir(), "strut-node-judge-"));
      strut = await createStrut({ workspace: new GraphWorkspaceStore(graph, { materializeDir: join(scratch, "steps"), appsDir: join(scratch, "apps") }), dataDir: scratch, store: new MemoryRunStore(), ...OFF });
      authoring = buildClaimsAuthoring({ graph, workspace: strut.workspace, getRegistry: async () => strut.getRegistry() });
      await install(DESK, "desk");
      await install(NOSY, "nosy");
      await make("desk", "DeskKind", "essay");
      for (const name of ["a1", "a2", "a3"]) await make("desk", "DeskAnswer", name);
    });
    after(async () => {
      await strut?.close?.().catch(() => {});
      await tb.close(graph);
      await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
    });

    it("node/set-claims: what must hold of a node, exactly, spoken by its package", async () => {
      assert.deepEqual(await verdicts(answer("a1")), []);
      const said = (await ok("node/set-claims", { node: KIND, claims: [LENGTH, READS] }, "ada")).claims;
      assert.deepEqual(said.map((c: { text: string; checks: Array<{ name: string; external: boolean; type?: string }> }) => [c.text, c.checks.map((k) => [k.name, k.external, k.type])]), [
        [LENGTH.text, [["acme/desk/long-enough", false, "acme/desk/long-enough"]]],
        [READS.text, [["a reader", true, undefined]]],
      ]);
      length = { id: said[0].id, check: said[0].checks[0].id };
      reads = { id: said[1].id, check: said[1].checks[0].id };
      // Strut's own listing reads them: the package's, each check for when it asks, stamped with who it was said for.
      assert.deepEqual((await listed(KIND)).map((c) => [c.speaker, c.status, c.checks.map((k) => [k.policy, k.publisher])]), [
        ["acme/desk", "unknown", [["manual", "ada"]]],
        ["acme/desk", "unknown", [["manual", "ada"]]],
      ]);
      // Said again as it is: nothing is written, whoever says it.
      assert.deepEqual((await ok("node/set-claims", { node: KIND, claims: [LENGTH, READS] }, "bob")).claims.map((c: { id: string; checks: Array<{ id: string }> }) => [c.id, c.checks[0]!.id]), [
        [length.id, length.check],
        [reads.id, reads.check],
      ]);
    });

    it("a journey's claim on the same node is another speaker's, and each leaves the other's alone", async () => {
      const journeys = [{ journey: "writes-one", claim: "A person writes an essay end to end" }];
      assert.deepEqual(await authoring.reconcileNodeClaims(KIND, journeys), { name: KIND, added: 1, existing: 0, retired: 0 });
      assert.equal((await ok("node/set-claims", { node: KIND, claims: [LENGTH, READS] })).claims.length, 2);
      // The package's external check is named, as a journey's is: it is still not a journey's.
      assert.deepEqual(await authoring.reconcileNodeClaims(KIND, journeys), { name: KIND, added: 0, existing: 1, retired: 0 });
      assert.deepEqual((await listed(KIND)).map((c) => c.speaker).sort(), ["acme/desk", "acme/desk", "yaml"]);
    });

    it("node/judge: strut runs each step check over one answer now, and the verdict's source is the answer", async () => {
      const good = await ok("node/judge", { node: KIND, source: answer("a1"), input: { text: "A long enough essay about pets." } });
      assert.deepEqual([good.node, good.source, good.version, good.evidence, good.costUsd], [KIND, "DeskAnswer/a1", "1", 1, 0]);
      assert.deepEqual(
        good.verdicts.map((v: Record<string, unknown>) => [v["text"], v["external"] ?? false, v["supports"], v["content"], v["mode"]]),
        [
          [LENGTH.text, false, true, "31 characters, 20 asked", "observed"],
          [READS.text, true, undefined, undefined, undefined],
        ],
      );
      const short = await ok("node/judge", { node: KIND, source: answer("a2"), input: { text: "Too short." }, claims: [length.id] });
      assert.deepEqual(short.verdicts.map((v: Record<string, unknown>) => [v["supports"], v["content"]]), [[false, "10 characters, 20 asked"]]);
      // Each answer has its own verdict: read from the answer, never from the claim's whole history.
      assert.deepEqual((await verdicts(answer("a1"))).map((c) => [c.text, c.status, c.assertedOnly]), [[LENGTH.text, "supported", false]]);
      const [refuted] = await verdicts(answer("a2"));
      assert.deepEqual([refuted.claim, refuted.status, refuted.verdicts.map((v: { check: string; supports: boolean; content: string }) => [v.check, v.supports, v.content])], [length.id, "refuted", [[length.check, false, "10 characters, 20 asked"]]]);
      assert.deepEqual(await verdicts(answer("a3")), []);
      const rows = await strut.verifier!.reader.evidenceOfSource({ type: "DeskAnswer", ref: (await strut.verifier!.reader.subjectRefId({ kind: "node", name: "DeskAnswer/a2" }))! });
      assert.deepEqual(rows.map((e) => [e.about?.kind, e.about?.name, e.source?.node_type, e.check_id]), [["node", KIND, "DeskAnswer", length.check]]);
    });

    it("node/judge: an answer judged again is measured again, and the newest verdict decides", async () => {
      await ok("node/judge", { node: KIND, source: answer("a2"), input: { text: "Now it is long enough to say something." }, claims: [length.id] });
      const [now] = await verdicts(answer("a2"));
      assert.deepEqual([now.status, now.verdicts.length, now.verdicts[0].supports], ["supported", 1, true]);
      // The kind's own ledger still reads: its newest measurement, as any subject's.
      const ledger = await strut.verifier!.nodeLedger(KIND);
      assert.equal(ledger.find((c) => c.id === length.id)?.status, "supported");
    });

    it("node/vouch: the caller's own word on one answer, asserted, answering an external check", async () => {
      const no = await ok("node/vouch", { node: KIND, source: answer("a1"), claim: reads.id, check: reads.check, supports: false, content: "The second paragraph repeats the first" }, "cy");
      assert.match(no.evidence, /^[a-z0-9]+$/);
      const mine = await verdicts(answer("a1"));
      assert.deepEqual(mine.map((c) => [c.text, c.status, c.assertedOnly]), [
        [LENGTH.text, "supported", false],
        [READS.text, "refuted", true],
      ]);
      assert.deepEqual(mine[1].verdicts.map((v: Record<string, unknown>) => [v["check"], v["supports"], v["content"], v["mode"], v["by"]]), [[reads.check, false, "The second paragraph repeats the first", "asserted", "cy"]]);
      // A later word is the newest, which decides; with nobody on the call, it is the package's.
      await ok("node/vouch", { node: KIND, source: answer("a1"), claim: reads.id, check: reads.check, supports: true, content: "Fixed: it reads well now" });
      const after = await verdicts(answer("a1"));
      assert.deepEqual([after.map((c) => c.status), after[1].verdicts[0].by], [["supported", "supported"], "acme/desk"]);
      await refused("desk", "node/vouch", { node: KIND, source: answer("a1"), claim: "nope", supports: true, content: "x" }, /claim "nope" is not an active claim/);
      await refused("desk", "node/vouch", { node: KIND, source: answer("a1"), claim: reads.id, check: length.check, supports: true, content: "x" }, /is not an active check of that claim/);
    });

    it("a check runs as whoever it was said for, read off their call: no input names anyone", async () => {
      // Ada says one rule; later Bob adds another. Each check keeps the one who wrote it.
      const WHO = (n: number) => ({ text: `Rule ${n} of a letter`, checks: [{ type: "acme/desk/who", config: { source: "{{ input.source }}" } }] });
      const LETTER = "DeskKind/letter";
      await make("desk", "DeskKind", "letter");
      await ok("node/set-claims", { node: LETTER, claims: [WHO(1)] }, "ada");
      await ok("node/set-claims", { node: LETTER, claims: [WHO(1), WHO(2)] }, "bob");
      // Whoever made the instance asks: the answer is never theirs to pay for.
      const judged = await ok("node/judge", { node: LETTER, source: answer("a3") }, "a-worker");
      assert.deepEqual(judged.verdicts.map((v: { text: string; content: string }) => [v.text, v.content]), [
        ["Rule 1 of a letter", "DeskAnswer/a3 ran for ada"],
        ["Rule 2 of a letter", "DeskAnswer/a3 ran for bob"],
      ]);
      // Said by nobody (a schedule's run), a check bills nobody.
      await ok("node/set-claims", { node: LETTER, claims: [WHO(3)] });
      assert.deepEqual((await ok("node/judge", { node: LETTER, source: answer("a3") }, "a-worker")).verdicts.map((v: { content: string }) => v.content), ["DeskAnswer/a3 ran for nobody"]);
    });

    it("said again: a sentence the list drops is retired, a changed check is edited in place, and verdicts given stay", async () => {
      assert.equal((await verdicts(answer("a3"))).length, 3);
      const stricter = { ...LENGTH, checks: [{ type: "acme/desk/long-enough", config: { text: "{{ input.text }}", min: 200 } }] };
      const said = (await ok("node/set-claims", { node: KIND, claims: [stricter] }, "bob")).claims;
      assert.deepEqual(said.map((c: { id: string; text: string }) => [c.id, c.text]), [[length.id, LENGTH.text]]);
      assert.notEqual(said[0].checks[0].id, length.check);
      // An answer accepted under the old check was accepted: its verdict stands.
      assert.deepEqual((await verdicts(answer("a2"))).map((c) => c.status), ["supported"]);
      // Judged now, it is held to the new one.
      const again = await ok("node/judge", { node: KIND, source: answer("a2"), input: { text: "Now it is long enough to say something." } });
      assert.deepEqual(again.verdicts.map((v: { supports: boolean; content: string }) => [v.supports, v.content]), [[false, "39 characters, 200 asked"]]);
      // The journey's claim on the node is not the list's.
      assert.deepEqual((await listed(KIND)).map((c) => c.speaker).sort(), ["acme/desk", "yaml"]);
      assert.equal((await ok("node/set-claims", { node: "DeskKind/letter", claims: [] })).claims.length, 0);
    });

    it("a check that gives no verdict writes nothing and says why", async () => {
      await make("desk", "DeskKind", "note");
      await make("desk", "DeskAnswer", "n1");
      await ok("node/set-claims", { node: "DeskKind/note", claims: [{ text: "A note is checked", checks: [{ type: "acme/desk/broken", config: {} }] }] });
      const judged = await ok("node/judge", { node: "DeskKind/note", source: answer("n1") });
      assert.deepEqual(judged.verdicts.map((v: { skipped: string; supports?: boolean }) => [v.skipped, v.supports]), [["cannot-launch", undefined]]);
      assert.equal(judged.evidence, 0);
      assert.deepEqual(await verdicts(answer("n1")), []);
    });

    it("is held to the types the calling package declares, node and source alike", async () => {
      await make("nosy", "NosyThing", "t1");
      await refused("nosy", "node/set-claims", { node: KIND, claims: [LENGTH] }, /node_claims_fenced: .*acme\/nosy, which declares only NosyThing/);
      await refused("nosy", "node/verdicts", { source: answer("a1") }, /node_claims_fenced: .*may not author or verify claims on DeskAnswer/);
      await refused("nosy", "node/judge", { node: "NosyThing/t1", source: answer("a1") }, /node_claims_fenced: .*DeskAnswer/);
      await refused("nosy", "node/vouch", { node: "NosyThing/t1", source: answer("a1"), claim: length.id, supports: true, content: "x" }, /node_claims_fenced: .*DeskAnswer/);
      // Its own are its to say; strut's own types have kinds of their own.
      assert.equal((await call("nosy", "node/set-claims", { node: "NosyThing/t1", claims: [{ text: "A thing is a thing", checks: [{ description: "Someone looks" }] }] })).ok.claims.length, 1);
      await refused("nosy", "node/set-claims", { node: "Concept/Job", claims: [LENGTH] }, /node_claims_fenced/);
      // A node that is not there.
      await refused("desk", "node/set-claims", { node: "DeskKind/no-such", claims: [LENGTH] }, /node "DeskKind\/no-such" is not in the graph/);
      await refused("desk", "node/judge", { node: KIND, source: answer("no-such") }, /node_claims_no_node: the source DeskAnswer\/no-such is not in the graph/);
      // A claim is its speaker's: another's is not vouched for here.
      const journey = (await listed(KIND)).find((c) => c.speaker === "yaml")!.id;
      await refused("desk", "node/vouch", { node: KIND, source: answer("a1"), claim: journey, supports: true, content: "x" }, /is not acme\/desk's/);
      // These checks fire when asked, and are real steps with a config that fits.
      await refused("desk", "node/set-claims", { node: KIND, claims: [{ ...LENGTH, checks: [{ ...LENGTH.checks[0], policy: "always" }] }] }, /these checks run when the node's keeper asks/);
      await refused("desk", "node/set-claims", { node: KIND, claims: [{ text: "No step", checks: [{ type: "acme/desk/nope", config: {} }] }] }, /step type "acme\/desk\/nope" not found/);
    });
  });
}
