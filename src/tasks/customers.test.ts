import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createTasks, memoryTaskStores, openTaskStores } from "./tasks.js";
import { taskRoutes } from "./routes.js";

function suite(label: string, makeStores: () => ReturnType<typeof memoryTaskStores> | Promise<ReturnType<typeof memoryTaskStores>>) {
  describe(`customers (${label})`, () => {
    it("creates, updates, lists, funds, tracks spend, manages skill requests, and guards deletion", async () => {
      const stores = await makeStores();
      const svc = createTasks({ open: async () => stores });
      try {
        // 1. Create a customer
        const created = await svc.customers.save(
          {
            name: "Acme Robotics",
            contactName: "Ada Lovelace",
            contactEmail: "ada@acme.example",
            billingAddress: "lnbc1acme",
            selfServe: true,
            note: "Enterprise robotics annotation",
          },
          "admin",
        );
        assert.equal(created.id, "acme-robotics");
        assert.equal(created.status, "active");
        assert.equal(created.selfServe, true);
        assert.equal(created.changedBy, "admin");

        // 2. Deposit funds & refund
        const dep1 = await svc.customers.addDeposit(created.id, { amountSats: 50_000, reference: "inv-001", note: "Initial funding" }, "admin");
        assert.equal(dep1.deposit.amountMsat, 50_000_000);
        assert.equal(dep1.summary.depositedMsat, 50_000_000);
        assert.equal(dep1.summary.availableMsat, 50_000_000);

        const ref1 = await svc.customers.addDeposit(created.id, { amountSats: 5_000, kind: "refund", note: "Partial credit" }, "admin");
        assert.equal(ref1.deposit.amountMsat, -5_000_000);
        assert.equal(ref1.summary.depositedMsat, 45_000_000);

        // 3. Link a paid task type to the customer
        const savedType = await svc.capability.setType(
          "acme/label-frame",
          {
            app: "strut/tasks",
            answer: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
            paySats: 100,
            customerId: created.id,
          },
          "admin",
        );
        assert.equal(savedType.customerId, created.id);

        // 4. Create & fulfill a task to verify spend is reflected in customer summary
        await svc.capability.ensure({
          type: "acme/label-frame",
          workflow: "wf",
          runId: "r1",
          path: "s1",
          show: { title: "Frame 1" },
        });
        await svc.capability.setWorker("worker-1", { status: "active" }, "admin");
        const taken = await svc.worker.next("worker-1", { type: "acme/label-frame" });
        assert.ok(!("none" in taken));
        // While working, workingMsat is 100_000
        const mid = await svc.customers.get(created.id);
        assert.equal(mid?.summary.workingMsat, 100_000);
        assert.equal(mid?.summary.availableMsat, 45_000_000 - 100_000);

        await svc.worker.submit("worker-1", { lease: taken.lease, answer: { label: "robot" } });
        const after = await svc.customers.get(created.id);
        assert.equal(after?.summary.spentMsat, 100_000);
        assert.equal(after?.summary.workingMsat, 0);
        assert.equal(after?.summary.availableMsat, 45_000_000 - 100_000);
        assert.equal(after?.taskTypes.length, 1);

        // 5. Skill / task-type requests
        const req = await svc.customers.saveRequest(
          created.id,
          { title: "3D LiDAR bounding boxes", description: "Need 3D boxes on warehouse scans", budgetSats: 250_000 },
          "admin",
        );
        assert.equal(req.status, "open");
        const updatedReq = await svc.customers.saveRequest(
          created.id,
          { id: req.id, title: "3D LiDAR bounding boxes", status: "fulfilled", taskType: "acme/label-frame" },
          "admin",
        );
        assert.equal(updatedReq.status, "fulfilled");
        assert.equal(updatedReq.taskType, "acme/label-frame");

        // 6. List customers
        const list = await svc.customers.list();
        assert.equal(list.length, 1);
        assert.equal(list[0]!.summary.taskTypesCount, 1);
        assert.equal(list[0]!.summary.openRequestsCount, 0);

        // 7. Deletion refused while owning task types or having deposits
        await assert.rejects(() => svc.customers.delete(created.id), /in_use/);

        // 8. A fresh customer with no types/deposits can be deleted
        const temp = await svc.customers.save({ name: "Temp Co" }, "admin");
        const del = await svc.customers.delete(temp.id);
        assert.equal(del.deleted, true);
        assert.equal(await svc.customers.get(temp.id), undefined);
      } finally {
        await svc.close();
      }
    });
  });
}

suite("memory", () => memoryTaskStores());

suite("sqlite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "strut-customers-"));
  const stores = await openTaskStores({ dataDir: dir });
  const close = stores.close.bind(stores);
  return {
    ...stores,
    close: async () => {
      await close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
});

describe("customer HTTP routes", () => {
  it("serves CRUD, deposits, and requests under /tasks/customers", async () => {
    const svc = createTasks({ open: async () => memoryTaskStores() });
    const app = new Hono();
    taskRoutes(app, {
      isFull: async () => true,
      actorOf: async () => "admin",
      tasks: svc.capability,
      customers: svc.customers,
    });
    try {
      const post = await app.request("/tasks/customers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Wayne Enterprises", selfServe: true }),
      });
      assert.equal(post.status, 200);
      const { customer } = (await post.json()) as { customer: { id: string; name: string } };
      assert.equal(customer.id, "wayne-enterprises");

      const dep = await app.request(`/tasks/customers/${customer.id}/deposits`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amountSats: 100_000, reference: "wire-42" }),
      });
      assert.equal(dep.status, 200);

      const req = await app.request(`/tasks/customers/${customer.id}/requests`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Receipt OCR", budgetSats: 50_000 }),
      });
      assert.equal(req.status, 200);

      const get = await app.request(`/tasks/customers/${customer.id}`);
      assert.equal(get.status, 200);
      const detail = (await get.json()) as { customer: { name: string }; deposits: unknown[]; requests: unknown[]; summary: { depositedMsat: number } };
      assert.equal(detail.customer.name, "Wayne Enterprises");
      assert.equal(detail.deposits.length, 1);
      assert.equal(detail.requests.length, 1);
      assert.equal(detail.summary.depositedMsat, 100_000_000);
    } finally {
      await svc.close();
    }
  });
});
