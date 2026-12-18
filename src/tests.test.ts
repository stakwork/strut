import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTests, testsPath, WROTE_FILE } from "./tests.js";
import { clearTestPeople, runsOf } from "./test-cleanup.js";
import { MemoryRunStore } from "./store.js";
import { openLedger } from "./payments/ledger.js";
import { MemoryLedgerStore } from "./payments/ledger-memory.js";

const DAY = 86_400_000;
const unknown = async () => false;

describe("tests (load tests, plans/scale-tests.md item 4)", () => {
  it("a new person with a live token joins its test; a known one, an expired or unknown token adds no one", async () => {
    let now = 1_800_000_000_000;
    const tests = createTests(undefined, { now: () => now });
    const { test, token } = await tests.create({ by: "admin", minutes: 10 });
    assert.match(token, /^strut-test\./);
    assert.equal(test.until, new Date(now + 600_000).toISOString());

    assert.deepEqual(await tests.signUp(token, "p256:new", unknown), { test: { ...test, people: ["p256:new"] } });
    assert.equal(tests.isTestPerson("p256:new"), true);
    assert.deepEqual(await tests.signUp(token, "p256:new", unknown), { skipped: "already" });
    assert.deepEqual(await tests.signUp(token, "p256:real", async (a) => a === "p256:real"), { skipped: "known" });
    assert.deepEqual(await tests.signUp("strut-test.nope", "p256:other", unknown), { skipped: "not-live" });
    assert.deepEqual(await tests.signUp(undefined, "p256:other", unknown), { skipped: "no-token" });
    assert.equal(tests.isTestPerson("p256:real"), false);

    now += 600_001;
    assert.deepEqual(await tests.signUp(token, "p256:late", unknown), { skipped: "not-live" });
    assert.equal(await tests.live(token), undefined);
    // Past `until`, its people stay never-paid until it is deleted.
    assert.equal(tests.isTestPerson("p256:new"), true);
  });

  it("the pass (item 5): a live token from the test's address passes; another address, another token, after `until` or once deleted, it does not", async () => {
    let now = 1_800_000_000_000;
    const tests = createTests(undefined, { now: () => now });
    const { test, token } = await tests.create({ by: "admin", minutes: 10, address: "203.0.113.7" });
    const other = await tests.create({ by: "admin", minutes: 10, address: "203.0.113.8" });
    assert.equal(tests.passes(token, "203.0.113.7"), true);
    assert.equal(tests.passes(` ${token} `, "203.0.113.7"), true, "read as sent, trimmed");
    assert.equal(tests.passes(token, "198.51.100.1"), false, "a leaked token lifts nothing elsewhere");
    assert.equal(tests.passes(other.token, "203.0.113.7"), false, "another test's token is held to its own address");
    assert.equal(tests.passes(undefined, "203.0.113.7"), false);
    assert.equal(tests.passes("strut-test.nope", "203.0.113.7"), false);
    // A test made with no address (from before item 5) passes nobody.
    const bare = await tests.create({ by: "admin", minutes: 10 });
    assert.equal(tests.passes(bare.token, "unknown"), false);
    await tests.remove(other.test.id, DAY);
    assert.equal(tests.passes(other.token, "203.0.113.8"), false, "deleted: at once");
    now += 600_001;
    assert.equal(tests.passes(token, test.address!), false, "past until: at once");
  });

  it("a live test's people skip the daily caps; past `until` they do not, though they stay never-paid", async () => {
    let now = 1_800_000_000_000;
    const tests = createTests(undefined, { now: () => now });
    const { token } = await tests.create({ by: "admin", minutes: 10, address: "203.0.113.7" });
    await tests.signUp(token, "p256:t", unknown);
    assert.equal(tests.inLiveTest("p256:t"), true);
    assert.equal(tests.inLiveTest("p256:other"), false);
    now += 600_001;
    assert.equal(tests.inLiveTest("p256:t"), false, "past until: the caps hold again");
    assert.equal(tests.isTestPerson("p256:t"), true, "still never paid until deleted");
  });

  it("keeps only the token's hash on disk, and reads the records back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-tests-"));
    try {
      const file = testsPath(dir);
      const a = createTests(file);
      const { test, token } = await a.create({ by: "key", minutes: 5, address: "203.0.113.7" });
      await a.signUp(token, "p256:x", unknown);
      await a.saved();
      const raw = await readFile(file, "utf8");
      assert.ok(!raw.includes(token), "the token itself is never written");
      const b = createTests(file);
      assert.deepEqual((await b.get(test.id))?.people, ["p256:x"]);
      assert.equal((await b.get(test.id))?.address, "203.0.113.7");
      assert.equal(b.isTestPerson("p256:x"), true);
      assert.equal((await b.live(token))?.id, test.id);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a deleted test's people are no longer test people, and their older sessions are refused", async () => {
    let now = 1_800_000_000_000;
    const tests = createTests(undefined, { now: () => now });
    const { test, token } = await tests.create({ by: "admin", minutes: 10 });
    await tests.signUp(token, "p256:t", unknown);
    const oldExp = now + 30 * DAY;
    now += 1000;
    await tests.remove(test.id, 30 * DAY);
    assert.equal(tests.isTestPerson("p256:t"), false);
    assert.equal(await tests.get(test.id), undefined);
    assert.equal(tests.clearedSession("p256:t", oldExp, 30 * DAY), true);
    assert.equal(tests.clearedSession("p256:t", now + 1 + 30 * DAY, 30 * DAY), false, "a session started after the clearing holds");
    assert.equal(tests.clearedSession("p256:someone", oldExp, 30 * DAY), false);
  });

  it("two sign-ups of one person at once join once", async () => {
    const tests = createTests();
    const { test, token } = await tests.create({ by: "admin", minutes: 10 });
    await Promise.all([tests.signUp(token, "p256:a", unknown), tests.signUp(token, "p256:a", unknown)]);
    assert.deepEqual((await tests.get(test.id))?.people, ["p256:a"]);
  });

  it("200 sign-ups at once all land, none twice, without a rewrite each", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-tests-burst-"));
    try {
      const file = testsPath(dir);
      const tests = createTests(file);
      const { test, token } = await tests.create({ by: "admin", minutes: 10 });
      const actors = Array.from({ length: 200 }, (_, i) => `p256:${i}`);
      // Each signs up twice at once; `known` answers after a turn, as a lookup does.
      const known = async () => {
        await new Promise((r) => setImmediate(r));
        return false;
      };
      const got = await Promise.all([...actors, ...actors].map((a) => tests.signUp(token, a, known)));
      assert.equal(got.filter((g) => "test" in g).length, 200);
      assert.equal(got.filter((g) => "skipped" in g && g.skipped === "already").length, 200);
      const people = (await tests.get(test.id))!.people;
      assert.equal(people.length, 200);
      assert.equal(new Set(people).size, 200);
      // The writes coalesced: one in flight and one behind it hold the latest state.
      await tests.saved();
      assert.deepEqual([...((await createTests(file).get(test.id))?.people ?? [])].sort(), [...actors].sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("1,000 graph writes by test people are appends to tests-wrote.jsonl, never a rewrite of tests.json; DELETE drops only that test's lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-tests-wrote-"));
    try {
      const file = testsPath(dir);
      const tests = createTests(file);
      const a = await tests.create({ by: "admin", minutes: 10 });
      const b = await tests.create({ by: "admin", minutes: 10 });
      await tests.signUp(a.token, "p256:a", unknown);
      await tests.signUp(b.token, "p256:b", unknown);
      await tests.saved();
      const before = await stat(file);
      const json = await readFile(file, "utf8");

      for (let i = 0; i < 1000; i++) tests.wrote(i % 2 ? "p256:a" : "p256:b", { kind: i % 10 ? "node" : "edge", ref_id: `r${i}`, namespace: "default" });
      tests.wrote("p256:ordinary", { kind: "node", ref_id: "theirs" });
      await tests.saved();

      const after = await stat(file);
      assert.equal(await readFile(file, "utf8"), json, "tests.json is the test records alone, untouched");
      assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs], "and never rewritten");
      assert.ok(!json.includes("r999"));
      const lines = (await readFile(join(dir, WROTE_FILE), "utf8")).trim().split("\n");
      assert.equal(lines.length, 1000, "one line per write, none for someone who is not a test person");
      assert.deepEqual(JSON.parse(lines[1]!), { by: "p256:a", kind: "node", ref_id: "r1", namespace: "default" });
      assert.equal((await tests.wroteBy(["p256:a"])).length, 500);
      // A restart reads the lines back.
      assert.equal((await createTests(file).wroteBy(["p256:a", "p256:b"])).length, 1000);

      // DELETE: test a's person's lines go, test b's stay.
      await tests.remove(a.test.id, 1000);
      assert.deepEqual(await tests.wroteBy(["p256:a"]), []);
      assert.equal((await tests.wroteBy(["p256:b"])).length, 500);
      assert.equal((await readFile(join(dir, WROTE_FILE), "utf8")).trim().split("\n").length, 500);
      // Appends after the drop land after it.
      tests.wrote("p256:b", { kind: "node", ref_id: "later" });
      assert.equal((await tests.wroteBy(["p256:b"])).length, 501);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a burst of sign-ups is a few file writes, never one each", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-tests-writes-"));
    try {
      const file = testsPath(dir);
      const tests = createTests(file);
      const { token } = await tests.create({ by: "admin", minutes: 10 });
      const { watch } = await import("node:fs");
      let renames = 0;
      const w = watch(dir, (event, name) => {
        if (event === "rename" && name === "tests.json") renames++;
      });
      await Promise.all(Array.from({ length: 100 }, (_, i) => tests.signUp(token, `p256:w${i}`, unknown)));
      await tests.saved();
      await new Promise((r) => setTimeout(r, 50));
      w.close();
      assert.ok(renames <= 6, `tests.json was replaced ${renames} times for 100 sign-ups`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("clearTestPeople", () => {
  it("clears every store, calls each package's cleanup step with the people, and lists the packages that name none", async () => {
    const calls: Array<[string, string, unknown]> = [];
    const got = await clearTestPeople(["p256:a", "p256:b"], {
      stores: { sessions: async (p) => p.length, runs: async () => 3 },
      packages: async () => [{ package: "acme", cleanup: "acme/clear-test" }, { package: "zeta" }, { package: "beta" }],
      runPackageStep: async (type, pkg, config) => {
        calls.push([type, pkg, config]);
        return { cleared: 7 };
      },
    });
    assert.deepEqual(calls, [["acme/clear-test", "acme", { people: ["p256:a", "p256:b"] }]]);
    assert.deepEqual(got, { cleared: { sessions: 2, runs: 3, "package:acme": 7 }, kept: ["beta", "zeta"] });
  });

  it("a run of theirs still going is cancelled and marked running (the DELETE's 409), not a failure", async () => {
    const store = new MemoryRunStore();
    const at = new Date().toISOString();
    await store.append("w", "r1", { type: "run.start", ts: at, runId: "r1", workflow: "w", actor: "p256:a" } as never);
    let cancelled = 0;
    const got = await clearTestPeople(["p256:a"], {
      stores: { runs: runsOf({ store, dataDir: tmpdir(), keys: async () => ["w"], live: () => ({ cancel: () => void cancelled++ }), unpark: async () => {} }) },
      packages: async () => [],
      runPackageStep: async () => ({}),
    });
    assert.equal(cancelled, 1);
    assert.equal(got.failed?.length, 1);
    assert.equal(got.failed?.[0]?.running, true);
    assert.match(got.failed![0]!.error, /still going and are cancelled/);
  });

  it("names what failed, and goes on with the rest", async () => {
    const got = await clearTestPeople(["p256:a"], {
      stores: {
        runs: async () => {
          throw new Error("disk");
        },
        ledger: async () => 1,
      },
      packages: async () => [{ package: "acme", cleanup: "acme/clear" }],
      runPackageStep: async () => {
        throw new Error("no");
      },
    });
    assert.deepEqual(got.cleared, { ledger: 1 });
    assert.deepEqual(got.failed, [
      { store: "runs", error: "disk" },
      { package: "acme", error: "no" },
    ]);
  });
});

describe("the ledger forgets a test's workers (forgetWorkers)", () => {
  for (const kind of ["sqlite", "memory"] as const) {
    it(`removes their pay, take-backs and adjustments, takes them out of the day's totals, and keeps the books' guards (${kind})`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "strut-forget-workers-"));
      const ledger = kind === "sqlite" ? await openLedger({ dataDir: dir }) : new MemoryLedgerStore();
      try {
        const at = Date.parse("2026-12-17T10:00:00Z");
        const pay = (lease: string, worker: string, msat: number) => ledger.pay({ lease, task: `t-${lease}`, worker, type: "scan", msat, at, releases: at + DAY });
        await pay("a1", "p256:t", 1_000);
        await pay("a2", "p256:t", 2_000);
        await pay("b1", "p256:o", 4_000);
        await ledger.takeBack({ lease: "a2", why: "wrong", at: at + 1 });
        await ledger.restore({ lease: "a2", at: at + 2 });
        await ledger.takeBack({ lease: "a2", why: "wrong again", at: at + 3 });
        await ledger.adjust({ key: "bonus-t", worker: "p256:t", kind: "bonus", type: "scan", msat: 500, at });
        await ledger.adjust({ key: "bonus-o", worker: "p256:o", kind: "bonus", type: "scan", msat: 300, at });

        const n = await ledger.forgetWorkers(["p256:t"]);
        assert.equal(n, 5, "two pay rows, one restore, one adjustment, one payee");
        assert.equal(await ledger.payeeEarned("p256:t"), 0);
        assert.equal(await ledger.payOf("a1"), undefined);
        assert.equal(await ledger.payeeEarned("p256:o"), 4_300);
        assert.deepEqual(
          (await ledger.payDaily()).map((d) => [d.day, d.type, d.answers, d.msat, d.takenBackAnswers, d.takenBackMsat]),
          [["2026-12-17", "scan", 1, 4_300, 0, 0]],
        );
        if (kind === "sqlite") {
          // The guards are back: no other pay row may go.
          const db = (ledger as unknown as { live(): { db: { prepare(s: string): { run(...a: unknown[]): unknown } } } }).live().db;
          assert.throws(() => db.prepare("delete from pay where worker = ?").run("p256:o"), /pay rows are kept/);
          assert.throws(() => db.prepare("delete from adjustments where worker = ?").run("p256:o"), /an adjustment is kept/);
        }
      } finally {
        await ledger.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
