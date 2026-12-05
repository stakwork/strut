import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTasks, memoryTaskStores, TaskError, type TaskErrorCode, type TasksService } from "./tasks.js";
import { createTaskTypes, SET_OWN_TYPE_STEP, type TaskTypesCapability } from "./set-type.js";
import { MemoryLedgerStore } from "../payments/ledger-memory.js";
import { RunController } from "../run-control.js";
import type { Proposal } from "../proposals.js";

/**
 * CUSTOMERS (plans/task-owners.md): a customer is a member whose account an
 * admin opened, named by the member's own id. Each task type belongs to one
 * customer or to the house. A customer's runs make tasks of their own types
 * alone, and only they (or an admin) make them; a customer sees their own
 * types and account alone; a customer saves their own types on a card they
 * accept. Workers are nobody's: any worker does any type they hold.
 */

const LABEL = { type: "object", properties: { label: { type: "string" } }, required: ["label"] };
// Members' ids as Stadeum makes them: `<email name>-<cuid>`.
const ADA = "ada-cm4x7k2q90000abcdefghij";
const BO = "bo-cm4x7k2q90001klmnopqrst";
const SAM = "sam-cm4x7k2q90002uvwxyzabc"; // a member who is no customer
const ADA_TYPE = "ada-label";
const BO_TYPE = "bo-label";
const HOUSE_TYPE = "house-label";

const refused = (code: TaskErrorCode, re?: RegExp) => (e: unknown) => e instanceof TaskError && e.code === code && (!re || re.test(e.message));

describe("customers: their own budget and task types (plans/task-owners.md)", () => {
  let ledger: MemoryLedgerStore;
  let svc: TasksService;
  let door: TaskTypesCapability;
  let proposals: Map<string, Proposal>;
  const adminRun = new RunController("admin-run", "label").forUnit();
  let n = 0;
  const ask = (type: string, principal?: string, control = new RunController(`r${n}`, "label").forUnit()) =>
    svc.capability.ensure({ type, workflow: "label", runId: `r${n}`, path: `label/ask#${n++}`, show: {} }, { control, ...(principal ? { principal } : {}) });
  const held = async (owner: string) => (await ledger.account(owner))!.heldMsat;

  beforeEach(async () => {
    ledger = new MemoryLedgerStore();
    svc = createTasks({
      open: async () => memoryTaskStores(),
      ledger: async () => ledger,
      ledgerIfAny: async () => ledger,
      adminRun: async (control) => control === adminRun,
    });
    proposals = new Map();
    door = createTaskTypes({
      tasks: svc.capability,
      proposal: async (id) => proposals.get(id) ?? null,
      customer: async (p) => !!(await ledger.account(p)),
      account: (owner, o) => svc.owners.get(owner, o),
    });
    for (const customer of [ADA, BO]) {
      await svc.owners.open(customer, "admin");
      await svc.owners.credit({ owner: customer, kind: "deposit", sats: 1000, key: "seed" }, "admin");
    }
    await svc.capability.setType(ADA_TYPE, { app: "workers", answer: LABEL, open: false, paySats: 10, owner: ADA }, "admin");
    await svc.capability.setType(BO_TYPE, { app: "workers", answer: LABEL, open: false, paySats: 10, owner: BO }, "admin");
    await svc.capability.setType(HOUSE_TYPE, { app: "workers", answer: LABEL, open: true, paySats: 10 }, "admin");
  });
  afterEach(async () => {
    await svc.close();
    await ledger.close();
  });

  describe("whose runs make whose tasks", () => {
    it("a customer's run makes their own type's task, its pay set aside from their account", async () => {
      assert.equal((await ask(ADA_TYPE, ADA)).created, true);
      assert.equal(await held(ADA), 10_000);
      assert.equal(await held(BO), 0);
    });

    it("a customer's run never makes another customer's task, nor the house's", async () => {
      await assert.rejects(ask(BO_TYPE, ADA), refused("refused", /is a customer's: only their own runs, or an admin's/));
      await assert.rejects(ask(HOUSE_TYPE, ADA), refused("refused", /not yours: a customer's runs make tasks of their own task types only/));
      assert.equal(await held(BO), 0, "nothing set aside from the other customer");
      assert.equal((await svc.capability.list({})).length, 0, "and nothing made");
    });

    it("a member who is no customer makes the house's tasks as before, and no customer's", async () => {
      assert.equal((await ask(HOUSE_TYPE, SAM)).created, true);
      assert.equal((await ask(HOUSE_TYPE)).created, true, "nor does a run with no person change");
      await assert.rejects(ask(ADA_TYPE, SAM), refused("refused"));
      await assert.rejects(ask(ADA_TYPE), refused("refused"), "a customer's type needs their run or an admin's");
    });

    it("an admin's run makes any customer's tasks, paid from that customer, and the house's", async () => {
      assert.equal((await ask(ADA_TYPE, undefined, adminRun)).created, true);
      assert.equal((await ask(BO_TYPE, ADA, adminRun)).created, true, "an admin's run whoever it bills");
      assert.equal((await ask(HOUSE_TYPE, undefined, adminRun)).created, true);
      assert.equal(await held(ADA), 10_000);
      assert.equal(await held(BO), 10_000);
    });
  });

  describe("what a customer sees", () => {
    it("a customer lists and reports their own types alone; anyone else sees every type", async () => {
      const names = async (cap: TaskTypesCapability) => (await cap.list()).map((t) => t.name).sort();
      assert.deepEqual(await names(door.forPrincipal(ADA)), [ADA_TYPE]);
      assert.deepEqual(await names(door.forPrincipal(BO)), [BO_TYPE]);
      assert.deepEqual(await names(door.forPrincipal(SAM)), [ADA_TYPE, BO_TYPE, HOUSE_TYPE].sort());
      assert.deepEqual(await names(door), [ADA_TYPE, BO_TYPE, HOUSE_TYPE].sort());

      await ask(ADA_TYPE, ADA);
      await ask(BO_TYPE, BO);
      const reported = async (cap: TaskTypesCapability, q?: { type?: string }) => (await cap.report(q)).map((r) => r.type).sort();
      assert.deepEqual(await reported(door.forPrincipal(ADA)), [ADA_TYPE]);
      assert.deepEqual(await reported(door.forPrincipal(ADA), { type: BO_TYPE }), [], "another's by name reads nothing");
      assert.deepEqual(await reported(door), [ADA_TYPE, BO_TYPE, HOUSE_TYPE].sort());
    });

    it("a customer reads their own account; nobody else has one to read", async () => {
      await ask(ADA_TYPE, ADA);
      const mine = await door.forPrincipal(ADA).account();
      assert.equal(mine.owner.owner, ADA);
      assert.equal(mine.owner.freeMsat, 990_000);
      assert.equal(mine.owner.heldMsat, 10_000);
      assert.deepEqual(mine.owner.types, [ADA_TYPE]);
      assert.deepEqual(mine.entries.map((e) => e.kind), ["hold", "deposit"]);
      await assert.rejects(door.forPrincipal(SAM).account(), /not_a_customer/);
      await assert.rejects(door.account(), /not_a_customer/);
    });
  });

  describe("a customer's own task types", () => {
    let id = 0;
    /** An accepted `task/set-own-type` proposal by `who`, for `input`. */
    const accepted = (who: string, input: Record<string, unknown>, step = SET_OWN_TYPE_STEP): string => {
      const p = `p${id++}`;
      proposals.set(p, {
        id: p,
        step,
        input,
        title: "t",
        status: "accepted",
        createdAt: new Date().toISOString(),
        by: { workflow: "job", runId: "turn", path: "work", actor: who, principal: who },
        decision: { action: "accept", at: new Date().toISOString(), by: who },
      } as Proposal);
      return p;
    };
    /** `change` over the type (its app named, as every save names one). */
    const save = (who: string, name: string, fields: Record<string, unknown>) => {
      const change = { app: "workers", ...fields };
      return door.saveOwn(name, change as never, { proposal: accepted(who, { name, ...change }) });
    };

    it("saves a new type owned by the customer who accepted it, and they alone see it", async () => {
      const saved = await save(ADA, "ada-sort", { app: "workers", answer: LABEL, open: false, paySats: 5 });
      assert.equal(saved.owner, ADA);
      assert.equal(saved.changedBy, ADA);
      assert.ok((await door.forPrincipal(ADA).list()).some((t) => t.name === "ada-sort"));
      assert.ok(!(await door.forPrincipal(BO).list()).some((t) => t.name === "ada-sort"));
      assert.equal((await ask("ada-sort", ADA)).created, true, "and their runs ask it");
      await assert.rejects(ask("ada-sort", BO), refused("refused"));
    });

    it("changes the customer's own type, keeping what an admin set", async () => {
      await svc.capability.setType(ADA_TYPE, { app: "workers", answer: LABEL, open: false, paySats: 10, owner: ADA, starter: true }, "admin");
      const saved = await save(ADA, ADA_TYPE, { title: "Label a photo" });
      assert.equal(saved.title, "Label a photo");
      assert.equal(saved.starter, true, "an admin's starter kept");
      assert.equal(saved.owner, ADA);
    });

    it("never touches a name another customer or the house has", async () => {
      await assert.rejects(save(ADA, BO_TYPE, { title: "mine now" }), /name_taken/);
      await assert.rejects(save(ADA, HOUSE_TYPE, { title: "mine now" }), /name_taken/);
      assert.equal((await svc.capability.types()).find((t) => t.name === BO_TYPE)?.owner, BO);
    });

    it("refuses what an admin alone sets: owner, workflows, a check, a step grader", async () => {
      for (const change of [{ owner: BO }, { owner: null }, { starter: true }, { standing: { workflow: "w" } }, { round: { workflow: "w" } }, { onGroupSubmit: { workflow: "w" } }, { check: { step: "llm" } }]) {
        await assert.rejects(save(ADA, ADA_TYPE, change), /set_own_type_needs_yes|admin_field/, JSON.stringify(change));
      }
      await assert.rejects(save(ADA, ADA_TYPE, { tests: { grade: { step: "llm" } } }), /admin_field/);
      await assert.rejects(save(ADA, ADA_TYPE, { copies: { max: 3, compare: { step: "llm" } } }), /admin_field/);
    });

    it("changes pay and copies only while none of the type's tasks are out", async () => {
      await ask(ADA_TYPE, ADA);
      await assert.rejects(save(ADA, ADA_TYPE, { paySats: 500 }), /open_tasks/);
      await assert.rejects(save(ADA, ADA_TYPE, { copies: { max: 3, onDisagree: "more" } }), /open_tasks/);
      assert.equal((await save(ADA, ADA_TYPE, { title: "Label it" })).paySats, 10, "anything else changes");
      for (const t of await svc.capability.list({ type: ADA_TYPE, status: "open" })) await svc.cancel(t.id);
      assert.equal((await svc.capability.list({ type: ADA_TYPE, status: "open" })).length, 0);
      assert.equal((await save(ADA, ADA_TYPE, { paySats: 500 })).paySats, 500, "once none is out");
    });

    it("saves only as the apply of the customer's own accepted card, and only for a customer", async () => {
      const name = "ada-new";
      const change = { app: "workers", answer: LABEL, open: false };
      await assert.rejects(door.saveOwn(name, change as never, { proposal: "nope" }), /set_own_type_needs_yes/);
      const pending = accepted(ADA, { name, ...change });
      proposals.get(pending)!.status = "pending";
      await assert.rejects(door.saveOwn(name, change as never, { proposal: pending }), /set_own_type_needs_yes/);
      await assert.rejects(door.saveOwn(name, { ...change, paySats: 99 } as never, { proposal: accepted(ADA, { name, ...change }) }), /set_own_type_needs_yes/, "another input than accepted");
      await assert.rejects(door.saveOwn(name, change as never, { proposal: accepted(ADA, { name, ...change }, "task/set-type") }), /set_own_type_needs_yes/, "another step's record");
      await assert.rejects(save(SAM, name, change), /not_a_customer/);
    });
  });
});
