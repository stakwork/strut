/**
 * THE PAY DOOR (src/payments/package-pay.ts): a package that holds
 * `requires.pay` records what people earn here, as rows of its own in the
 * ledger's worker pay, and nothing on the door sends money.
 *
 * First the door over both ledger stores: namespaced writes, holds, take-
 * backs and restores, adjustments under a cap, reads in the package's own
 * terms, and the task store's rows reading as before. Then the grant on a
 * real strut: two packages installed from `file:`, one whose `strut.yaml`
 * says `requires.pay: true` and one that does not — only the first's steps
 * hold `ctx.services.pay`, and a person's balance counts what it booked.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { flow, step } from "../core.js";
import { createStrut, type Strut } from "../createStrut.js";
import { readPackage } from "../packages/format.js";
import type { InstallResult } from "../packages/install.js";
import type { InstalledPackage } from "../packages/installed.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";
import { openLedger, type LedgerStore } from "./ledger.js";
import { MemoryLedgerStore } from "./ledger-memory.js";
import { payDoor, type PayCapability } from "./package-pay.js";

const impls: Array<{ name: string; make(dir: string): Promise<LedgerStore> }> = [
  { name: "SqliteLedgerStore", make: (dir) => openLedger({ dataDir: dir }) },
  { name: "MemoryLedgerStore", make: async () => new MemoryLedgerStore() },
];

const HOUR = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 10, 12);
/** A task store's lease and task: 32 hex, as src/tasks/tasks.ts makes them. */
const LEASE = "a".repeat(32);
const TASK = "b".repeat(32);

for (const impl of impls) {
  describe(`the pay door: ${impl.name}`, () => {
    let dir = "";
    let ledger: LedgerStore;
    let clock = T0;
    let pay: (pkg: string, actor?: string) => PayCapability;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-package-pay-"));
      ledger = await impl.make(dir);
      clock = T0;
      const door = payDoor({ ledger: async () => ledger, now: () => clock });
      pay = (pkg, actor) => door(pkg, { ...(actor ? { actor } : {}), workflow: "acme/work/run", runId: "run-1", path: "book" });
    });
    afterEach(async () => {
      await ledger.close();
      await rm(dir, { recursive: true, force: true });
    });

    it("books under the package's prefix, once per ref, and answers in the package's own terms", async () => {
      const acme = pay("acme/work");
      const first = await acme.book({ to: "ada", msat: 5_000, ref: "answer-1", label: "transcribe" });
      assert.equal(first.existing, false);
      assert.deepEqual(first.earning, { ref: "answer-1", to: "ada", msat: 5_000, label: "transcribe", at: T0, releases: T0, workflow: "acme/work/run", runId: "run-1", path: "book" });
      // In the ledger: the package's rows, by their namespaced lease, task and type.
      const row = await ledger.payOf("acme/work:answer-1");
      assert.equal(row?.task, "acme/work:answer-1");
      assert.equal(row?.type, "acme/work:transcribe");
      assert.equal(row?.worker, "ada");
      // The same ref again books nothing, whatever it says now.
      const again = await acme.book({ to: "bob", msat: 9_000, ref: "answer-1" });
      assert.equal(again.existing, true);
      assert.equal(again.earning.to, "ada");
      assert.equal(again.earning.msat, 5_000);
      // No label: `pay`.
      assert.equal((await acme.book({ to: "ada", msat: 1_000, ref: "answer-2" })).earning.label, "pay");
      assert.deepEqual(await acme.balance("ada"), { totalMsat: 6_000, heldMsat: 0, withdrawableMsat: 6_000 });
      assert.equal(await acme.earned("ada"), 6_000);
      assert.deepEqual(await acme.balance("bob"), { totalMsat: 0, heldMsat: 0, withdrawableMsat: 0 });
    });

    it("a package never reaches another package's rows, nor the task store's", async () => {
      await ledger.pay({ lease: LEASE, task: TASK, worker: "ada", type: "transcribe", msat: 7_000, at: T0, releases: T0 + HOUR });
      const acme = pay("acme/work");
      const other = pay("other/work");
      await acme.book({ to: "ada", msat: 5_000, ref: "r1", holdUntil: T0 + HOUR });
      // The same ref is another package's own row.
      assert.equal((await other.book({ to: "ada", msat: 2_000, ref: "r1", holdUntil: T0 + HOUR })).existing, false);
      assert.deepEqual((await acme.earnings(["r1"])).map((e) => e.msat), [5_000]);
      assert.deepEqual((await other.earnings(["r1"])).map((e) => e.msat), [2_000]);
      // Its take-back reaches its own row alone.
      assert.equal((await other.takeBack({ ref: "r1", why: "wrong" })).result, "taken");
      assert.equal((await acme.earnings(["r1"]))[0]!.takenBack, undefined);
      // The task store's lease and task, named as a ref, are the package's own (none).
      assert.equal((await acme.takeBack({ ref: LEASE, why: "x" })).result, "none");
      assert.deepEqual(await acme.earnings([TASK, LEASE]), []);
      assert.equal((await ledger.payOf(LEASE))?.takenBack, undefined);
      // The task store reads its own as before.
      assert.deepEqual((await ledger.payFor([TASK])).map((e) => e.lease), [LEASE]);
      const days = await ledger.payDaily();
      assert.deepEqual(days.map((d) => d.type).sort(), ["acme/work:pay", "other/work:pay", "transcribe"]);
      assert.equal(days.find((d) => d.type === "transcribe")?.msat, 7_000);
      // One balance: what each booked, less what was taken back.
      assert.deepEqual(await acme.balance("ada"), { totalMsat: 12_000, heldMsat: 12_000, withdrawableMsat: 0, nextReleaseAt: T0 + HOUR });
    });

    it("holds until holdUntil: taken back and restored while held, the person's once it releases", async () => {
      const acme = pay("acme/work", "staff-1");
      await acme.book({ to: "ada", msat: 5_000, ref: "r", holdUntil: T0 + HOUR });
      assert.deepEqual(await acme.balance("ada"), { totalMsat: 5_000, heldMsat: 5_000, withdrawableMsat: 0, nextReleaseAt: T0 + HOUR });
      const taken = await acme.takeBack({ ref: "r", why: "a review said no" });
      assert.equal(taken.result, "taken");
      assert.equal(taken.earning?.takenBackWhy, "a review said no");
      assert.equal(taken.earning?.takenBackBy, "staff-1", "the run's person");
      assert.equal((await acme.balance("ada")).totalMsat, 0);
      assert.equal(await acme.earned("ada"), 0);
      // Again: as it stands.
      assert.equal((await acme.takeBack({ ref: "r", why: "again" })).result, "taken");
      const restored = await acme.restore({ ref: "r" });
      assert.equal(restored.result, "restored");
      assert.equal(restored.earning?.takenBack, undefined);
      assert.equal((await acme.balance("ada")).totalMsat, 5_000);
      assert.equal((await acme.restore({ ref: "r" })).result, "none", "nothing taken back");
      // Past its hold it is the person's.
      clock = T0 + HOUR;
      assert.equal((await acme.takeBack({ ref: "r", why: "late" })).result, "released");
      assert.deepEqual(await acme.balance("ada"), { totalMsat: 5_000, heldMsat: 0, withdrawableMsat: 5_000 });
      // A ref that booked nothing.
      assert.equal((await acme.takeBack({ ref: "nope", why: "x" })).result, "none");
      // A hold in the past is no hold.
      const now = await acme.book({ to: "ada", msat: 1_000, ref: "old", holdUntil: T0 });
      assert.equal(now.earning.releases, clock);
    });

    it("adjusts at once, once per key, under a cap on what one person got on a ref", async () => {
      const acme = pay("acme/work", "staff-1");
      const first = await acme.adjust({ to: "ada", msat: 3_000, key: "bonus-1", ref: "group-7", capMsat: 5_000, note: "fast and right" });
      assert.equal(first.existing, false);
      assert.deepEqual(first.adjustment, { key: "bonus-1", to: "ada", msat: 3_000, label: "pay", at: T0, ref: "group-7", note: "fast and right", by: "staff-1" });
      assert.equal((await acme.adjust({ to: "ada", msat: 3_000, key: "bonus-1", ref: "group-7", capMsat: 5_000 })).existing, true);
      await assert.rejects(acme.adjust({ to: "ada", msat: 3_000, key: "bonus-2", ref: "group-7", capMsat: 5_000 }), (err: Error) => {
        assert.match(err.message, /^over_cap: /);
        assert.match(err.message, /on group-7 already/, "the package's own ref");
        assert.doesNotMatch(err.message, /acme\/work:/);
        return true;
      });
      // Another package's same ref and key are its own.
      assert.equal((await pay("other/work").adjust({ to: "ada", msat: 3_000, key: "bonus-1", ref: "group-7", capMsat: 5_000 })).existing, false);
      await assert.rejects(acme.adjust({ to: "ada", msat: 1_000, key: "b3", capMsat: 5_000 }), /^Error: bad_request: capMsat caps what was given on a ref/);
      assert.deepEqual(await acme.balance("ada"), { totalMsat: 6_000, heldMsat: 0, withdrawableMsat: 6_000 });
      assert.deepEqual(await ledger.adjustmentTotals({ types: ["transcribe"] }), [], "the task store's types read as before");
    });

    it("reads several people's balances; one with nothing earned is left out", async () => {
      const acme = pay("acme/work");
      await acme.book({ to: "ada", msat: 1_000, ref: "1" });
      await acme.book({ to: "bob", msat: 2_000, ref: "2", holdUntil: T0 + HOUR });
      const all = await acme.balances(["ada", "bob", "cy"]);
      assert.deepEqual(Object.keys(all).sort(), ["ada", "bob"]);
      assert.equal(all["bob"]!.heldMsat, 2_000);
      assert.deepEqual(await acme.balances([]), {});
    });

    it("refuses a ref, a label, an amount or a hold it cannot keep", async () => {
      const acme = pay("acme/work");
      await assert.rejects(acme.book({ to: "ada", msat: 1_000, ref: "" }), /^Error: bad_request: ref is required/);
      await assert.rejects(acme.book({ to: "ada", msat: 1_000, ref: "x".repeat(257) }), /^Error: bad_request: ref is at most 256/);
      await assert.rejects(acme.book({ to: "ada", msat: 1_000, ref: "a\nb" }), /no control characters/);
      await assert.rejects(acme.book({ to: "", msat: 1_000, ref: "r" }), /^Error: bad_request: to is required/);
      await assert.rejects(acme.book({ to: "ada", msat: 0, ref: "r" }), /^Error: bad_request: msat is whole msat > 0/);
      await assert.rejects(acme.book({ to: "ada", msat: 1.5, ref: "r" }), /msat is whole msat/);
      await assert.rejects(acme.book({ to: "ada", msat: 1_000, ref: "r", label: "Not:A label" }), /^Error: bad_request: a label is/);
      await assert.rejects(acme.book({ to: "ada", msat: 1_000, ref: "r", holdUntil: 1.5 }), /holdUntil is epoch ms/);
      assert.equal(await ledger.payOf("acme/work:r"), undefined);
    });

    it("holds, releases and charges a customer's account: the charge one write with the earning, short refused", async () => {
      const CUSTOMER = "ada-cm4x7k2q90000abcdefghij";
      await ledger.openAccount({ owner: CUSTOMER });
      await ledger.accountCredit({ owner: CUSTOMER, kind: "deposit", msat: 10_000, key: "seed" });
      const acme = pay("acme/work", "staff-1");
      const account = async () => acme.account(CUSTOMER);
      assert.deepEqual(await account(), { owner: CUSTOMER, paidMsat: 10_000, spentMsat: 0, heldMsat: 0, freeMsat: 10_000 });
      assert.equal(await acme.account("nobody"), null);
      assert.deepEqual(Object.keys(await acme.accounts([CUSTOMER, "nobody"])), [CUSTOMER]);
      assert.deepEqual(await acme.accounts([]), {});

      // A turn's pay set aside, once per ref; more than is free is refused, and nothing is held.
      assert.deepEqual(await acme.hold({ owner: CUSTOMER, ref: "turn-1", msat: 4_000 }), { held: 4_000, existing: false });
      assert.deepEqual(await acme.hold({ owner: CUSTOMER, ref: "turn-1", msat: 4_000 }), { held: 4_000, existing: true });
      await assert.rejects(acme.hold({ owner: CUSTOMER, ref: "turn-2", msat: 7_000 }), /^Error: insufficient_funds: .* 6 sats free; this sets aside 7/);
      await assert.rejects(acme.hold({ owner: "nobody", ref: "turn-2", msat: 1_000 }), /^Error: unknown_owner: /);
      await assert.rejects(acme.hold({ owner: "Not An Owner", ref: "turn-2", msat: 1_000 }), /^Error: bad_request: owner: /);
      assert.deepEqual(await account(), { owner: CUSTOMER, paidMsat: 10_000, spentMsat: 0, heldMsat: 4_000, freeMsat: 6_000 });

      // A release gives back what a ref set aside, once; another package never reaches it.
      await acme.hold({ owner: CUSTOMER, ref: "turn-r", msat: 2_000 });
      assert.deepEqual(await pay("other/work").release({ ref: "turn-r" }), { releasedMsat: 0 });
      assert.deepEqual(await acme.release({ ref: "turn-r" }), { releasedMsat: 2_000 });
      assert.deepEqual(await acme.release({ ref: "turn-r" }), { releasedMsat: 0 });
      assert.equal((await account())!.freeMsat, 6_000);

      // The earning and its charge: the hold under the same ref first.
      const booked = await acme.book({ to: "bob", msat: 4_000, ref: "turn-1", payer: CUSTOMER });
      assert.equal(booked.existing, false);
      assert.deepEqual([booked.chargedMsat, booked.shortMsat], [4_000, 0]);
      assert.deepEqual(await account(), { owner: CUSTOMER, paidMsat: 10_000, spentMsat: 4_000, heldMsat: 0, freeMsat: 6_000 });
      const again = await acme.book({ to: "bob", msat: 4_000, ref: "turn-1", payer: CUSTOMER });
      assert.deepEqual([again.existing, again.chargedMsat, again.shortMsat], [true, 0, 0], "the same ref again charges nothing");
      const charge = (await ledger.accountEntries(CUSTOMER)).find((e) => e.kind === "charge")!;
      assert.equal(charge.lease, "acme/work:turn-1");

      // Then what is free; what neither covers is the house's.
      await acme.hold({ owner: CUSTOMER, ref: "turn-3", msat: 1_000 });
      const short = await acme.book({ to: "bob", msat: 8_000, ref: "turn-3", payer: CUSTOMER });
      assert.deepEqual([short.chargedMsat, short.shortMsat], [6_000, 2_000]);
      assert.deepEqual(await account(), { owner: CUSTOMER, paidMsat: 10_000, spentMsat: 10_000, heldMsat: 0, freeMsat: 0 });
      assert.equal((await acme.balance("bob")).totalMsat, 12_000, "the worker earns it all");

      // One write: a payer with no account books nothing.
      await assert.rejects(acme.book({ to: "bob", msat: 1_000, ref: "turn-4", payer: "nobody" }), /^Error: unknown_owner: /);
      assert.equal(await ledger.payOf("acme/work:turn-4"), undefined);
      assert.equal((await acme.balance("bob")).totalMsat, 12_000);
      // A book without a payer is the house's, as before.
      assert.equal("chargedMsat" in (await acme.book({ to: "bob", msat: 1_000, ref: "turn-5" })), false);

      // An adjustment is charged from what is free, or refused.
      await assert.rejects(acme.adjust({ to: "bob", msat: 1_000, key: "time-1", payer: CUSTOMER }), /^Error: insufficient_funds: .* 0 sats free/);
      assert.equal((await acme.balance("bob")).totalMsat, 13_000, "nothing given");
      await ledger.accountCredit({ owner: CUSTOMER, kind: "deposit", msat: 3_000, key: "more" });
      const time = await acme.adjust({ to: "bob", msat: 1_000, key: "time-1", payer: CUSTOMER });
      assert.deepEqual([time.existing, time.chargedMsat, time.shortMsat], [false, 1_000, 0]);
      assert.equal((await acme.adjust({ to: "bob", msat: 1_000, key: "time-1", payer: CUSTOMER })).chargedMsat, 0);
      assert.deepEqual(await account(), { owner: CUSTOMER, paidMsat: 13_000, spentMsat: 11_000, heldMsat: 0, freeMsat: 2_000 });
      await assert.rejects(acme.adjust({ to: "bob", msat: 1_000, key: "time-2", payer: "nobody" }), /^Error: unknown_owner: /);
    });

    it("has nothing that sends money, reads the wallet or names a destination", () => {
      assert.deepEqual(Object.keys(pay("acme/work")).sort(), ["account", "accounts", "adjust", "balance", "balances", "book", "earned", "earnings", "hold", "release", "restore", "takeBack"]);
      assert.ok(Object.isFrozen(pay("acme/work")));
    });
  });
}

describe("the pay door's reads with no ledger yet", () => {
  it("answer nothing, and open no ledger", async () => {
    let opened = 0;
    const door = payDoor({
      ledger: async () => {
        opened++;
        return new MemoryLedgerStore();
      },
      ledgerIfAny: async () => null,
    });
    const acme = door("acme/work", {});
    assert.deepEqual(await acme.balance("ada"), { totalMsat: 0, heldMsat: 0, withdrawableMsat: 0 });
    assert.deepEqual(await acme.balances(["ada"]), {});
    assert.equal(await acme.earned("ada"), 0);
    assert.deepEqual(await acme.earnings(["r"]), []);
    assert.equal(await acme.account("ada"), null);
    assert.deepEqual(await acme.accounts(["ada"]), {});
    assert.deepEqual(await acme.release({ ref: "r" }), { releasedMsat: 0 });
    assert.equal(opened, 0);
  });
});

/** A step that does what its config says through `ctx.services.pay`, or
 *  says it has none. */
const PAY_STEP = (type: string) => `import { z, defineStep } from "strut";
export default defineStep({
  type: ${JSON.stringify(type)},
  input: z.object({ op: z.string(), args: z.any().optional() }),
  output: z.any(),
  async run(cfg, ctx) {
    const pay = ctx.services.pay;
    if (cfg.op === "has") return { has: !!pay };
    if (!pay) throw new Error("no pay on this step's bag");
    return { result: await pay[cfg.op](cfg.args) };
  },
});
`;

describe("requires.pay on a real strut", () => {
  const saved = process.env["STRUT_API_KEY"];
  let root = "";
  let strut: Strut;
  const writeTree = async (files: Record<string, string>, name: string) => {
    const dir = join(root, "src", name);
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    return dir;
  };
  const install = async (files: Record<string, string>, name: string) => {
    const res = await strut.app.request("/packages/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ref: `file:${await writeTree(files, name)}` }) });
    const body = (await res.json()) as InstallResult & { error?: string };
    assert.equal(res.status, 201, body.error);
    return body;
  };
  /** Runs `type` as one step of a workflow, as `actor`. */
  const call = async (type: string, op: string, args?: unknown, actor = "staff-1") => {
    const r = await strut.run(flow("t", { input: z.object({}).passthrough(), steps: [step("s", type, { op, ...(args === undefined ? {} : { args }) })] }), {}, { actor });
    return r;
  };

  before(async () => {
    delete process.env["STRUT_API_KEY"];
    root = await mkdtemp(join(tmpdir(), "strut-package-pay-"));
    strut = await createStrut({
      workspace: new WorkspaceManager(join(root, "ws")),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false,
      builder: false,
      orchestrator: false,
      autoResume: false,
      systemWorkflows: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
      views: false,
      concepts: false,
      stt: false,
      jamie: false,
      earnings: false,
      tasksApp: false,
    });
    await install({ "strut.yaml": "package: acme/payer\nversion: 0.1.0\nrequires:\n  pay: true\n", "steps/pay.ts": PAY_STEP("acme/payer/pay") }, "payer");
    await install({ "strut.yaml": "package: acme/plain\nversion: 0.1.0\n", "steps/pay.ts": PAY_STEP("acme/plain/pay") }, "plain");
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    if (saved !== undefined) process.env["STRUT_API_KEY"] = saved;
  });

  it("reads the grant from strut.yaml, strictly", async () => {
    const dir = await writeTree({ "strut.yaml": "package: acme/bad\nversion: 0.1.0\nrequires:\n  pay: yes please\n" }, "bad");
    await assert.rejects(readPackage(dir), /requires\.pay is true or left out/);
  });

  it("records it on the install: GET /packages says which package books pay", async () => {
    const { packages } = (await (await strut.app.request("/packages")).json()) as { packages: InstalledPackage[] };
    assert.equal(packages.find((p) => p.package === "acme/payer")?.pay, true);
    assert.equal(packages.find((p) => p.package === "acme/plain")?.pay, undefined);
  });

  it("puts pay on the granted package's steps alone, namespaced to it", async () => {
    assert.deepEqual((await call("acme/payer/pay", "has")).output, { has: true });
    assert.deepEqual((await call("acme/plain/pay", "has")).output, { has: false });
    // Not on the shared bag either: strut's own steps and a workflow's never see it.
    assert.equal((strut.services as Record<string, unknown>)["pay"], undefined);
    const refused = await call("acme/plain/pay", "book", { to: "ada", msat: 1_000, ref: "r" });
    assert.equal(refused.status, "error");
    assert.match(refused.error?.message ?? "", /no pay on this step's bag/);

    const booked = await call("acme/payer/pay", "book", { to: "ada", msat: 4_000, ref: "answer-1", label: "transcribe" });
    assert.equal(booked.status, "success", booked.error?.message);
    const { result } = booked.output as { result: { earning: { ref: string; label: string; runId: string; workflow: string } } };
    assert.equal(result.earning.ref, "answer-1");
    assert.equal(result.earning.label, "transcribe");
    assert.equal(result.earning.runId, booked.runId, "the run that booked");
    const ledger = await strut.ledger();
    assert.equal((await ledger.payOf("acme/payer:answer-1"))?.msat, 4_000);
    // The person's one balance counts it.
    assert.equal((await ledger.payeeBalance("ada")).withdrawableMsat, 4_000);
    assert.deepEqual(((await call("acme/payer/pay", "balance", "ada")).output as { result: unknown }).result, { totalMsat: 4_000, heldMsat: 0, withdrawableMsat: 4_000 });
  });

  it("a person only a package paid sees it in task/me, and the payout's reserve takes it", async () => {
    // ada was booked 4,000 msat above, by the package alone.
    const me = await strut.tasks.worker.me("ada", {});
    assert.equal(me.balance.withdrawableMsat, 4_000);
    const ledger = await strut.ledger();
    await ledger.setPayoutSettings({ on: true, minSats: 1, workerDaySats: 1_000, serverDaySats: 1_000, by: "admin" });
    const reserved = await ledger.reservePayout({ key: "f".repeat(64), worker: "ada", address: "x", msat: 2_000, maxFeeMsat: 1_000, at: Date.now() });
    assert.equal(reserved.ok, true);
    assert.equal((await ledger.payeeBalance("ada")).withdrawableMsat, 1_000);
    await ledger.payoutFailed({ key: "f".repeat(64), why: "a test" });
  });

  it("a take-back is by the run's person", async () => {
    await call("acme/payer/pay", "book", { to: "bob", msat: 2_000, ref: "held", holdUntil: Date.now() + HOUR });
    const taken = await call("acme/payer/pay", "takeBack", { ref: "held", why: "wrong answer" }, "carol");
    assert.equal((taken.output as { result: { earning: { takenBackBy: string } } }).result.earning.takenBackBy, "carol");
  });

  it("a pinned version of the package's step holds pay as its active one does", async () => {
    const payer = (await strut.workspace.listStepVersions("acme/payer/pay")).active;
    const plain = (await strut.workspace.listStepVersions("acme/plain/pay")).active;
    assert.deepEqual((await call(`acme/payer/pay@${payer}`, "has")).output, { has: true });
    assert.deepEqual((await call(`acme/plain/pay@${plain}`, "has")).output, { has: false });
  });
});
