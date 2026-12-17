/**
 * TEST PEOPLE on a real server (plans/scale-tests.md item 4): an admin
 * starts a load test and gets its token; a NEW person who signs up carrying
 * it is one of its people; they are never paid, though their earnings are
 * counted; and deleting the test clears what they did — and nothing of an
 * ordinary visitor's — and asks each package with a cleanup step to clear
 * its own.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createStrut, type Strut } from "./createStrut.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { RUN_STEP_FLOW } from "./run-step.js";
import { encodeBolt11 } from "./payments/bolt11.js";
import { FakePayer, FakeWallet } from "./payments/fake-wallet.js";
import { lightningCapability } from "./payments/lightning.js";
import { payoutMessage } from "./payments/payouts.js";
import { WALLET_ENV } from "./payments/settings.js";
import { createRemote } from "./remote.js";
import { MemorySecretStore } from "./secret-store.js";
import { p256Key, p256Sign, setEnv } from "./test-util/public-door.js";
import { appStateOf, graphOf } from "./test-cleanup.js";
import { actorSegment } from "./session-store.js";
import { appStateFile, updateAppState } from "./apps/state.js";
import { createAppMonitor } from "./apps/monitor.js";
import { createVisitorBudget, DEFAULT_VISITOR_LIMITS } from "./visitors.js";
import type { GraphBackend } from "./graph/backend.js";
import { seedConceptSchema, testBackends } from "./graph/test-util.js";
import { seedStrutDomain } from "./graph/schema-seed.js";
import { createNodeSchema } from "./graph/schema-crud.js";
import { createTests, TEST_HEADER } from "./tests.js";

const KEY = "test-people-key";
const json = { "content-type": "application/json" };
const keyed = { authorization: `Bearer ${KEY}`, ...json };
const CLEARED = [...WALLET_ENV, "STRUT_RATE_URL", "STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY"];
const RATE = { usdPerBtc: 100_000, at: new Date().toISOString(), source: "test" };
const HOUR = 3_600_000;
const ON = { on: true, minSats: 1_000, workerDaySats: 1_000_000, serverDaySats: 10_000_000 };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const newHash = () => sha256(randomBytes(32).toString("hex"));
const step = (type: string, body: string) => `import { z, defineStep } from "strut";\nexport default defineStep({ type: ${JSON.stringify(type)}, input: z.object({ people: z.array(z.string()) }), output: z.any(), async run(cfg, ctx) {${body}} });\n`;
/** Cleanup steps called, by package: what each was handed. */
const CALLED = "__testPeopleCleanups";

async function writeTree(dir: string, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}

describe("test people on a server (plans/scale-tests.md item 4)", () => {
  let dir: string;
  let restoreEnv: () => void;
  let strut: Strut;
  let payer: FakePayer;

  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://strut.test${path}`, init);
  const challenge = async () => ((await (await req("/visitors/challenge")).json()) as { challenge: string }).challenge;
  /** A person signs up with a new key, carrying `token` when given. */
  const signUp = async (token?: string, key?: CryptoKeyPair, name?: string) => {
    key ??= await p256Key();
    const c = await challenge();
    const res = await req("/visitors/session", { method: "POST", headers: { ...json, ...(token ? { [TEST_HEADER]: token } : {}) }, body: JSON.stringify({ challenge: c, method: "key", ...(name ? { name } : {}), ...(await p256Sign(key, c)) }) });
    assert.equal(res.status, 200, await res.clone().text());
    const { actor, token: session } = (await res.json()) as { actor: string; token: string };
    return { key, actor, session };
  };
  const startTest = async (minutes = 10) => {
    const res = await req("/tests", { method: "POST", headers: keyed, body: JSON.stringify({ minutes, address: "203.0.113.7" }) });
    assert.equal(res.status, 201, await res.clone().text());
    return (await res.json()) as { id: string; token: string; until: string; people: string[]; by: string; address: string };
  };
  const testOf = async (id: string) => ((await (await req("/tests", { headers: keyed })).json()) as { tests: Array<{ id: string; people: string[] }> }).tests.find((t) => t.id === id);
  const earned = async (msat: number, worker: string) => {
    const lease = randomUUID();
    await (await strut.ledger()).pay({ lease, task: `t-${lease}`, worker, type: "pet-match", msat, at: Date.now() - HOUR, releases: Date.now() - 1 });
  };
  const balance = async (worker: string) => (await (await strut.ledger()).payeeBalance(worker, { now: Date.now() })).totalMsat;
  /** A run `actor` launched, as the run store keeps a page's kept call. */
  const ranAs = async (actor: string) => {
    const runId = randomUUID();
    const at = new Date().toISOString();
    await strut.store.append(RUN_STEP_FLOW, runId, { type: "run.start", ts: at, runId, workflow: RUN_STEP_FLOW, actor } as never);
    await strut.store.finalize(RUN_STEP_FLOW, runId, { runId, workflow: RUN_STEP_FLOW, startedAt: at, finishedAt: at, durationMs: 0, status: "success", input: {}, actor });
    return runId;
  };
  const thread = (id: string, actor: string) =>
    strut.sessionStore.appendTurn(id, { system: "", messages: [{ role: "user", content: "hi" }], record: { workflow: "w", runId: randomUUID(), path: "a", actor, provider: "fake", model: "fake/model", routed: false } as never });

  beforeEach(async () => {
    dir = join(tmpdir(), `strut-test-people-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    restoreEnv = setEnv({ ...Object.fromEntries(CLEARED.map((k) => [k, undefined])), STRUT_API_KEY: KEY });
    const wallet = new FakeWallet({ startMsat: 100_000_000 });
    payer = new FakePayer();
    payer.wallet = wallet;
    strut = await createStrut({
      workspace: new WorkspaceManager(join(dir, "ws")),
      store: new MemoryRunStore(),
      webDist: join(dir, "dist"),
      scheduler: false,
      autoResume: false,
      services: { lightning: lightningCapability(wallet) } as never,
      payments: { rate: async () => RATE, payer },
    });
    await (await strut.ledger()).deposit({ msat: 100_000_000, paymentHash: "seed", at: Date.now() - 2 * HOUR });
    const view = await req("/public-view", { method: "PUT", headers: keyed, body: JSON.stringify({ visitors: { signIn: ["key"] } }) });
    assert.equal(view.status, 200, await view.clone().text());
    const on = await req("/tasks/payouts/settings", { method: "PUT", headers: keyed, body: JSON.stringify(ON) });
    assert.equal(on.status, 200, await on.clone().text());
  });
  afterEach(async () => {
    await strut.close();
    restoreEnv();
    await rm(dir, { recursive: true, force: true });
  });

  it("only an admin starts one, and is told its token once", async () => {
    assert.equal((await req("/tests", { method: "POST", headers: json, body: JSON.stringify({ minutes: 5 }) })).status, 401);
    const visitor = await signUp();
    const asVisitor = await req("/tests", { method: "POST", headers: { ...json, authorization: `Bearer ${visitor.session}` }, body: JSON.stringify({ minutes: 5 }) });
    assert.equal(asVisitor.status, 403);
    assert.equal((await req("/tests", { method: "POST", headers: keyed, body: JSON.stringify({ minutes: 0 }) })).status, 400);
    const t = await startTest();
    assert.match(t.token, /^strut-test\./);
    assert.deepEqual([t.by, t.address, t.people], ["key", "203.0.113.7", []]);
    const listed = await (await req("/tests", { headers: keyed })).text();
    assert.ok(!listed.includes(t.token), "the token is not listed");
    assert.equal((await req(`/tests/${t.id}`, { method: "DELETE", headers: { authorization: `Bearer ${visitor.session}` } })).status, 403);
  });

  it("a new person with the token becomes a test person; a known one does not; an expired token adds no one", async () => {
    const t = await startTest();
    const fresh = await signUp(t.token);
    // Known: signed in here before, then again with the token.
    const known = await signUp();
    await signUp(t.token, known.key);
    // Known by name alone (a host named them) — never signed in.
    const named = await p256Key();
    const namedActor = (await signUp(undefined, named)).actor;
    assert.deepEqual((await testOf(t.id))?.people, [fresh.actor]);
    assert.notEqual(namedActor, fresh.actor);

    const short = await startTest(0.001);
    await new Promise((r) => setTimeout(r, 100));
    const late = await signUp(short.token);
    assert.deepEqual((await testOf(short.id))?.people, []);
    assert.deepEqual((await testOf(t.id))?.people, [fresh.actor], late.actor);
  });

  it("200 people signing up at once with the token all land in the test, none twice", async () => {
    const t = await startTest();
    const people = await Promise.all(Array.from({ length: 200 }, () => signUp(t.token)));
    const listed = (await testOf(t.id))!.people;
    assert.equal(listed.length, 200);
    assert.equal(new Set(listed).size, 200);
    assert.deepEqual([...listed].sort(), people.map((p) => p.actor).sort());
  });

  it("each door that sends sats refuses a test person before the payer, while their earnings still count", async () => {
    const t = await startTest();
    const w = await signUp(t.token);
    await earned(5_000_000, w.actor);
    assert.equal(await balance(w.actor), 5_000_000, "their earnings are counted");

    // POST /visitors/withdraw: their host page's withdrawal.
    const c = await challenge();
    const inv = encodeBolt11({ msat: 2_000_000, paymentHash: newHash(), expirySecs: 3600 });
    const signed = await p256Sign(w.key, payoutMessage(c, { invoice: inv }));
    const page = await req("/visitors/withdraw", { method: "POST", headers: { ...json, authorization: `Bearer ${w.session}` }, body: JSON.stringify({ challenge: c, ...signed, invoice: inv }) });
    assert.equal(page.status, 403, await page.clone().text());
    assert.equal(((await page.json()) as { code: string }).code, "test_person");

    // A worker's <package>/withdraw, through the payouts door.
    await assert.rejects(strut.payouts.of(w.actor, `${"02".padEnd(66, "a")}_03${"ab".repeat(32)}_1099511627776`).withdraw({ msat: 2_000_000 }), /^PayoutError: test_person: |test_person: /);

    // POST /earnings/withdraw as them (the key acting as their actor).
    const inv2 = encodeBolt11({ msat: 2_000_000, paymentHash: newHash(), expirySecs: 3600 });
    const admin = await req("/earnings/withdraw", { method: "POST", headers: { ...keyed, "x-strut-actor": w.actor }, body: JSON.stringify({ invoice: inv2, msat: 2_000_000 }) });
    assert.equal(admin.status, 403, await admin.clone().text());
    assert.equal(((await admin.json()) as { code: string }).code, "test_person");

    assert.equal(payer.calls.length, 0, "the payer was never asked");
    assert.equal(await balance(w.actor), 5_000_000, "and the earnings are still theirs to count");
    // An ordinary visitor withdraws as before.
    const o = await signUp();
    await earned(5_000_000, o.actor);
    const c2 = await challenge();
    const inv3 = encodeBolt11({ msat: 2_000_000, paymentHash: newHash(), expirySecs: 3600 });
    const ok = await req("/visitors/withdraw", { method: "POST", headers: { ...json, authorization: `Bearer ${o.session}` }, body: JSON.stringify({ challenge: c2, ...(await p256Sign(o.key, payoutMessage(c2, { invoice: inv3 }))), invoice: inv3 }) });
    assert.equal(ok.status, 200, await ok.clone().text());
  });

  it("DELETE clears what test people did — runs, threads, earnings, names, sessions — and leaves an ordinary visitor's alone", async () => {
    const t = await startTest();
    const tp = await signUp(t.token, undefined, "Tess Test");
    const ord = await signUp(undefined, undefined, "Otto Ordinary");
    for (const who of [tp.actor, ord.actor]) {
      await earned(3_000_000, who);
      await ranAs(who);
      await thread(`app/demo/${actorSegment(who)}/chat`, who);
    }
    const days = async () => (await (await strut.ledger()).payDaily()).reduce((n, d) => n + d.msat, 0);
    assert.equal(await days(), 6_000_000);

    const res = await req(`/tests/${t.id}`, { method: "DELETE", headers: keyed });
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as { people: number; cleared: Record<string, number>; kept: string[] };
    assert.equal(body.people, 1);
    assert.equal(body.cleared["runs"], 1);
    assert.equal(body.cleared["sessions"], 1);
    assert.ok(body.cleared["ledger"]! >= 2, JSON.stringify(body.cleared));
    assert.ok(body.cleared["people"]! >= 2, "their name and their sign-in");

    // Theirs is gone.
    assert.equal(await balance(tp.actor), 0);
    assert.equal(await (await strut.ledger()).payeeEarned(tp.actor), 0);
    assert.equal(await days(), 3_000_000, "the day's totals lose what they added");
    assert.equal((await strut.people.names([tp.actor]))[tp.actor]?.name, undefined);
    assert.equal(await strut.people.knows(tp.actor), false);
    const runs = await Promise.all((await strut.store.listRuns(RUN_STEP_FLOW)).map((id) => strut.store.getRunSummary(RUN_STEP_FLOW, id)));
    assert.deepEqual(runs.map((r) => r?.actor), [ord.actor]);
    assert.deepEqual((await strut.sessionStore.list()).map((s) => s.id), [`app/demo/${actorSegment(ord.actor)}/chat`]);
    assert.equal(await testOf(t.id), undefined);
    // Their session is over; signing in again starts a new one.
    assert.equal((await req("/visitors", { headers: { authorization: `Bearer ${tp.session}` } })).status, 401);
    const again = await signUp(undefined, tp.key);
    assert.equal(again.actor, tp.actor);
    assert.equal((await req("/visitors", { headers: { authorization: `Bearer ${again.session}` } })).status, 200);

    // The ordinary visitor's is all there.
    assert.equal(await balance(ord.actor), 3_000_000);
    assert.equal((await strut.people.names([ord.actor]))[ord.actor]?.name, "Otto Ordinary");
    assert.equal((await req("/visitors", { headers: { authorization: `Bearer ${ord.session}` } })).status, 200);
    assert.equal((await req(`/tests/${t.id}`, { method: "DELETE", headers: keyed })).status, 404);
  });

  it("calls each package's cleanup step with the test's people, and lists a package that names none", async () => {
    const calls = ((globalThis as Record<string, unknown>)[CALLED] = [] as Array<{ pkg: string; people: string[] }>);
    const install = async (files: Record<string, string>, name: string) => {
      const res = await req("/packages/install", { method: "POST", headers: keyed, body: JSON.stringify({ ref: `file:${await writeTree(join(dir, "src", name), files)}` }) });
      assert.equal(res.status, 201, await res.clone().text());
    };
    await install(
      {
        "strut.yaml": "package: acme/tidy\nversion: 1.0.0\nprovides:\n  cleanup: forget\n",
        "steps/forget.ts": step("acme/tidy/forget", `globalThis.${CALLED}.push({ pkg: "acme/tidy", people: cfg.people }); return { cleared: cfg.people.length };`),
      },
      "tidy",
    );
    await install({ "strut.yaml": "package: acme/keeps\nversion: 1.0.0\n", "steps/noop.ts": step("acme/keeps/noop", "return {};") }, "keeps");
    const t = await startTest();
    const a = await signUp(t.token);
    const b = await signUp(t.token);
    const res = await req(`/tests/${t.id}`, { method: "DELETE", headers: keyed });
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as { cleared: Record<string, number>; kept: string[] };
    assert.deepEqual(calls, [{ pkg: "acme/tidy", people: [a.actor, b.actor] }]);
    assert.equal(body.cleared["package:acme/tidy"], 2);
    assert.ok(body.kept.includes("acme/keeps"), JSON.stringify(body.kept));
    assert.ok(!body.kept.includes("acme/tidy"));
  });

  it("a package names only one of its own steps to clean up", async () => {
    const res = await req("/packages/install", {
      method: "POST",
      headers: keyed,
      body: JSON.stringify({ ref: `file:${await writeTree(join(dir, "src", "bad"), { "strut.yaml": "package: acme/bad\nversion: 1.0.0\nprovides:\n  cleanup: nope\n", "steps/noop.ts": step("acme/bad/noop", "return {};") })}` }),
    });
    assert.notEqual(res.status, 201);
    assert.match(((await res.json()) as { error: string }).error, /provides\.cleanup: "nope" is not a step of the package/);
  });
});

describe("a purchase a test person proposed is never paid for", () => {
  it("remote/buy-credit refuses before anything is sent", async () => {
    let withdrew = 0;
    const remote = createRemote({
      store: new MemorySecretStore(),
      http: async () => {
        throw new Error("never asked");
      },
      withdraw: async () => {
        withdrew++;
        throw new Error("never paid");
      },
      canPay: async () => true,
      proposal: async (id) => ({ id, step: "remote/buy-credit", input: { url: "https://seller.example", usd: 5 }, status: "accepted", by: { workflow: "w", runId: "r", path: "p", actor: "p256:tester" } }) as never,
      testPerson: (a) => a === "p256:tester",
    } as never);
    await assert.rejects(remote.capability.buyCredit("https://seller.example", 5, { proposal: "x" }), /test_person: /);
    assert.equal(withdrew, 0);
  });
});

describe("the stores a test person leaves, cleared alone", () => {
  it("app state: each app's file of theirs, none of anyone else's", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-test-state-"));
    try {
      await updateAppState(dir, "demo", "p256:t", { a: 1 });
      await updateAppState(dir, "demo", "p256:o", { a: 2 });
      const n = await appStateOf({ dataDir: dir, apps: async () => ["demo", "other"] })(["p256:t"]);
      assert.equal(n, 1);
      const { stat } = await import("node:fs/promises");
      await assert.rejects(stat(appStateFile(dir, "demo", "p256:t")));
      await stat(appStateFile(dir, "demo", "p256:o"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the app monitor's call log and the visitor's daily counts", () => {
    const monitor = createAppMonitor();
    for (const viewer of ["p256:t", "p256:o"]) monitor.record({ app: "demo", version: "v1", type: "app/state", status: "ok", ms: 1, viewer } as never);
    assert.equal(monitor.forgetViewers(["p256:t"]), 1);
    assert.equal(monitor.calls("demo", "p256:t").calls.length, 0);
    assert.equal(monitor.calls("demo", "p256:o").calls.length, 1);
    const budget = createVisitorBudget();
    budget.spend("write", "p256:t");
    budget.spend("launch", "p256:o");
    assert.equal(budget.forget(["p256:t"]), 1);
    assert.equal(budget.check("launch", "p256:o", { ...DEFAULT_VISITOR_LIMITS, launchesPerDay: 1 }) !== null, true, "another's count stands");
  });
});

for (const tb of testBackends()) {
  describe(`a test person's graph writes (${tb.name})`, { skip: tb.skip }, () => {
    let graph: GraphBackend;
    before(async () => {
      graph = await tb.open();
      await tb.wipe(graph);
      if (graph.kind === "neo4j") await seedStrutDomain(graph);
      await seedConceptSchema(graph);
      await createNodeSchema(graph, graph.schemas, { type: "Book", attributes: { name: "string" } });
      await graph.schemas.createEdgeSchema("Book", "CITES", "Book", {});
      graph.schemas.invalidate();
    });
    after(() => tb.close(graph));

    it("erases the nodes and edges they created, as recorded when written, whatever the type — never anyone else's", async () => {
      const tests = createTests();
      const { token } = await tests.create({ by: "admin", minutes: 10 });
      await tests.signUp(token, "p256:t", async () => false);
      const stop = [graph.nodes.created.on((w) => tests.wrote(w.by, w)), graph.edges.created.on((w) => tests.wrote(w.by, w))];
      try {
        // An admin's two books, then what the test person's calls make.
        const a = await graph.nodes.write({ type: "Book", data: { name: "Admin A" }, created_by: "admin" });
        const b = await graph.nodes.write({ type: "Book", data: { name: "Admin B" }, created_by: "admin" });
        const theirs = await graph.nodes.write({ type: "Book", data: { name: "Test book" }, created_by: "p256:t" });
        const concept = await graph.nodes.write({ type: "Concept", data: { name: "Test concept" }, created_by: "p256:t" });
        // An edge they draw between two books that stay.
        const drawn = await graph.edges.write({ edge: "CITES", source_ref_id: a.ref_id, target_ref_id: b.ref_id, created_by: "p256:t" });
        const kept = await graph.edges.write({ edge: "CITES", source_ref_id: b.ref_id, target_ref_id: a.ref_id, created_by: "admin" });
        // Their upsert onto the admin's book finds it: not theirs to erase.
        const again = await graph.nodes.write({ type: "Book", data: { name: "Admin A" }, created_by: "p256:t" }, "upsert");
        assert.equal(again.ref_id, a.ref_id);
        assert.notEqual(again.outcome, "created");

        assert.deepEqual(
          (await tests.wroteBy(["p256:t"])).map((w) => [w.kind, w.ref_id]).sort(),
          [["edge", drawn.ref_id], ["node", concept.ref_id], ["node", theirs.ref_id]].sort(),
        );
        if (graph.kind === "neo4j") {
          // Why it is recorded: Neo4j keeps no created_by on a Book.
          const rows = await graph.query("MATCH (n:Data_Bank) WHERE n.created_by = 'p256:t' RETURN n.ref_id AS id", {});
          assert.deepEqual(rows.map((r) => r["id"]), [concept.ref_id]);
        }

        const erased: string[] = [];
        const n = await graphOf(graph, { erased: async (ref) => erased.push(ref), recorded: (who) => tests.wroteBy(who) })(["p256:t"]);
        assert.equal(n, 3);
        assert.deepEqual(erased.sort(), [theirs.ref_id, concept.ref_id].sort());
        assert.equal(await graph.reader.getNode(theirs.ref_id), null);
        assert.equal(await graph.reader.getNode(concept.ref_id), null);
        assert.ok(await graph.reader.getNode(a.ref_id));
        assert.ok(await graph.reader.getNode(b.ref_id));
        const cites = await graph.query(`MATCH ${graph.dialect.node("x", "Book")}-[r:CITES]->${graph.dialect.node("y", "Book")} RETURN r.ref_id AS id`, {});
        assert.deepEqual(cites.map((r) => r["id"]), [kept.ref_id]);
        // A second run (the DELETE sent again) finds nothing left.
        assert.equal(await graphOf(graph, { recorded: (who) => tests.wroteBy(who) })(["p256:t"]), 0);
      } finally {
        for (const s of stop) s();
      }
    });

    it("someone who is not a test person's writes are not recorded", async () => {
      const tests = createTests();
      const stop = graph.nodes.created.on((w) => tests.wrote(w.by, w));
      try {
        await graph.nodes.write({ type: "Book", data: { name: "Ordinary" }, created_by: "p256:o" });
        assert.deepEqual(await tests.wroteBy(["p256:o"]), []);
      } finally {
        stop();
      }
    });
  });
}
