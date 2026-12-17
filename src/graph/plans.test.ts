import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { GraphBackend } from "./backend.js";
import type { JobView } from "../job-index.js";
import { seedStrutDomain } from "./schema-seed.js";
import { nodeCount, testBackends } from "./test-util.js";
import { ensureJobNode } from "./projector.js";
import { PLAN_FILE, holdsPlans, planKeyOf, readPlan, readPlanFile, writePlan } from "./plans.js";
import jobPlan from "../steps/lib/job/plan.js";

const FILE = `---
title: Custom cake orders
items:
  - id: orders
    title: Order page on your website
    state: done
    job: 1792351234567
  - id: texts
    title: A text for each order
    summary: Safer device tokens for the texting service
    after: [orders, nowhere, texts]
    job: [gone-job]
  - id: delivery
    title: Delivery
    state: Later
  - id: Orders
    title: A second item keyed like the first
  - id: untitled
  - title: no id
---
# Cakes

## Overview
Customers order cakes on the website.
`;

describe("readPlanFile (pure)", () => {
  it("reads the items block: ids, titles, states, after, jobs, as text", () => {
    const plan = readPlanFile(FILE)!;
    assert.equal(plan.title, "Custom cake orders");
    assert.match(plan.text, /^# Cakes\n/);
    assert.deepEqual(
      plan.items.map((i) => [i.id, i.title, i.state, i.after, i.jobs]),
      [
        ["orders", "Order page on your website", "done", [], ["1792351234567"]],
        ["texts", "A text for each order", "planned", ["orders"], ["gone-job"]],
        ["delivery", "Delivery", "later", [], []],
      ],
      "an item keyed like an earlier one, one with no title and one with no id are left out; an after naming no item, or itself, is dropped; a job of digits stays text",
    );
    assert.equal(plan.items[1]!.summary, "Safer device tokens for the texting service");
  });

  it("one string where a list goes; an unknown state is planned; the title falls back to the first heading", () => {
    const plan = readPlanFile("---\nitems:\n  - id: a\n    title: A\n    state: doing\n  - id: b\n    title: B\n    after: a\n    job: j-1\n---\nintro\n# The heading\n")!;
    assert.deepEqual(plan.items.map((i) => [i.id, i.state, i.after, i.jobs]), [["a", "planned", [], []], ["b", "planned", ["a"], ["j-1"]]]);
    assert.equal(plan.title, "The heading");
  });

  it("a block that is not YAML is read line by line, so a title as people say it costs nothing", () => {
    // As a real plan job wrote it (2026-12-17): a title opening with a quoted
    // phrase is not YAML, and neither is one with a colon in it.
    const plan = readPlanFile(`---
title: Share a note: with someone else
items:
  - id: sharing
    title: Share a note with another account, view-only
  - id: shared-list
    title: "Shared with me" list, so the other person can find shared notes
    after: [sharing]
  - id: links
    title: 'Step 3: links'
    state: later
    after:
      - sharing
      - shared-list
    job: j-9
---
## Overview
`)!;
    assert.equal(plan.title, "Share a note: with someone else");
    assert.deepEqual(
      plan.items.map((i) => [i.id, i.title, i.state, i.after, i.jobs]),
      [
        ["sharing", "Share a note with another account, view-only", "planned", [], []],
        ["shared-list", '"Shared with me" list, so the other person can find shared notes', "planned", ["sharing"], []],
        ["links", "Step 3: links", "later", ["sharing", "shared-list"], ["j-9"]],
      ],
    );
  });

  it("nothing without a block that lists an item", () => {
    assert.equal(readPlanFile("# A plan\n\nNo block."), null);
    assert.equal(readPlanFile("---\ntitle: T\n---\nbody"), null);
    assert.equal(readPlanFile("---\nitems: [{ id: a }]\n---\n"), null, "no item with a title");
    assert.equal(readPlanFile("---\nitems: [unclosed\n---\n"), null, "not YAML");
    assert.equal(readPlanFile("---\n- a list\n---\n"), null);
  });
});

for (const tb of testBackends()) describe(`plans on ${tb.name}`, { skip: tb.skip }, () => {
  let backend: GraphBackend;
  before(async () => {
    backend = await tb.open();
  });
  after(async () => {
    await tb.close(backend);
  });
  beforeEach(async () => {
    await tb.wipe(backend);
    await seedStrutDomain(backend);
  });

  const view = (id: string) => ({ job: id, title: `Job ${id}`, usedAt: new Date().toISOString(), runs: [], artifacts: [], files: [], holds: [], urls: {}, repos: [], sessions: [] }) as unknown as JobView;
  const jobRef = async (id: string) => (await ensureJobNode(backend, { get: async () => view(id) }, id))!;
  const out = async (ref: string, edge: string) =>
    (await backend.reader.neighbors(ref, { edge_types: [edge], direction: "forward", limit: 100 })).edges.filter((e) => e.source === ref).map((e) => e.target).sort();
  /** The plan's steps by item id: ref_id and properties. */
  const steps = async (planRef: string) =>
    new Map(
      (await backend.reader.neighbors(planRef, { edge_types: ["HAS_STEP"], direction: "forward", limit: 100 })).nodes
        .filter((n) => n.node_type === "PlanStep")
        .map((n) => [String(n.properties["item_id"]), { ref: n.ref_id, ...n.properties }] as const),
    );

  it("writes the plan, its steps in order and their edges; a job the graph cannot find gets no edge", async () => {
    assert.equal(await holdsPlans(backend), true);
    const planJob = await jobRef("p/1");
    const itemJob = await jobRef("1792351234567");
    const asked: string[] = [];
    const r = await writePlan(backend, readPlanFile(FILE)!, {
      job: "p/1",
      jobRef: planJob,
      jobRefOf: async (id) => (asked.push(id), id === "1792351234567" ? itemJob : null),
    });
    assert.deepEqual([r.steps, r.removed], [3, 0]);
    assert.deepEqual(asked.sort(), ["1792351234567", "gone-job"]);
    assert.equal(await nodeCount(backend, "Plan"), 1);
    assert.equal(await nodeCount(backend, "PlanStep"), 3);

    const plan = (await backend.reader.getNode(r.planRef))!;
    assert.equal(plan.properties["title"], "Custom cake orders");
    assert.equal(plan.properties["job_id"], "p/1");
    assert.equal(plan.properties["plan_key"], planKeyOf("p/1"));
    assert.equal(plan.properties["path"], PLAN_FILE);
    assert.match(String(plan.properties["summary"]), /^# Cakes/);
    assert.deepEqual(await out(r.planRef, "IN_JOB"), [planJob]);

    const s = await steps(r.planRef);
    assert.deepEqual([...s.keys()].sort(), ["delivery", "orders", "texts"]);
    assert.deepEqual(["orders", "texts", "delivery"].map((id) => [s.get(id)!["state"], Number(s.get(id)!["position"])]), [["done", 1], ["planned", 2], ["later", 3]]);
    assert.deepEqual(await out(s.get("orders")!.ref, "IN_JOB"), [itemJob]);
    assert.deepEqual(await out(s.get("texts")!.ref, "AFTER"), [s.get("orders")!.ref]);
    assert.deepEqual(await out(s.get("texts")!.ref, "IN_JOB"), [], "the job the graph cannot find");

    assert.deepEqual(await readPlan(backend, "p/1"), {
      title: "Custom cake orders",
      items: [
        { id: "orders", title: "Order page on your website", state: "done", after: [], jobs: ["1792351234567"] },
        { id: "texts", title: "A text for each order", state: "planned", after: ["orders"], jobs: [] },
        { id: "delivery", title: "Delivery", state: "later", after: [], jobs: [] },
      ],
    }, "read back in the plan's order, an item's job by its id");
    assert.equal(await readPlan(backend, "p-none"), null, "a job with no plan");
  });

  it("a later version of the file lands on the same nodes: a step no longer listed is deleted, and each step's edges are the ones the file names now", async () => {
    const planJob = await jobRef("p-2");
    const itemJob = await jobRef("1792351234567");
    const at = { job: "p-2", jobRef: planJob, jobRefOf: async (id: string) => (id === "1792351234567" ? itemJob : null) };
    const first = await writePlan(backend, readPlanFile(FILE)!, at);
    const before = await steps(first.planRef);

    const second = await writePlan(
      backend,
      readPlanFile(`---
title: Custom cake orders
items:
  - id: orders
    title: Order page on your website
    state: done
  - id: texts
    title: A text for each order
    state: done
    job: "1792351234567"
  - id: pickup
    title: Pickup times
    after: [texts]
---
`)!,
      at,
    );
    assert.equal(second.planRef, first.planRef);
    assert.deepEqual([second.steps, second.removed], [3, 1]);
    assert.equal(await nodeCount(backend, "Plan"), 1);
    assert.equal(await nodeCount(backend, "PlanStep"), 3, "delivery is gone");

    const s = await steps(second.planRef);
    assert.deepEqual([...s.keys()].sort(), ["orders", "pickup", "texts"]);
    assert.equal(s.get("orders")!.ref, before.get("orders")!.ref);
    assert.equal(s.get("texts")!["state"], "done");
    assert.deepEqual(await out(s.get("orders")!.ref, "IN_JOB"), [], "its job is no longer named");
    assert.deepEqual(await out(s.get("texts")!.ref, "AFTER"), []);
    assert.deepEqual(await out(s.get("texts")!.ref, "IN_JOB"), [itemJob]);
    assert.deepEqual(await out(s.get("pickup")!.ref, "AFTER"), [s.get("texts")!.ref]);
    assert.equal(await backend.reader.getNode(before.get("delivery")!.ref), null);
    assert.deepEqual(
      (await readPlan(backend, "p-2"))!.items.map((i) => [i.id, i.state, i.after, i.jobs]),
      [["orders", "done", [], []], ["texts", "done", [], ["1792351234567"]], ["pickup", "planned", ["texts"], []]],
    );
  });

  it("job/plan reads it for a card; nothing where there is no graph", async () => {
    await writePlan(backend, readPlanFile(FILE)!, { job: "p-4", jobRef: await jobRef("p-4"), jobRefOf: async () => null });
    const read = (services: object) => jobPlan.run({ job: "p-4" }, { services } as never);
    assert.deepEqual(((await read({ graph: backend })) as { items: Array<{ id: string }> }).items.map((i) => i.id), ["orders", "texts", "delivery"]);
    assert.equal(await read({}), null);
  });

  it("a step is found by its words", async () => {
    const planJob = await jobRef("p-3");
    await writePlan(backend, readPlanFile(FILE)!, { job: "p-3", jobRef: planJob, jobRefOf: async () => null });
    const hit = await backend.reader.search({ q: "device tokens", types: ["PlanStep"] });
    assert.deepEqual(hit.nodes.map((n) => n.properties["item_id"]), ["texts"]);
    const plans = await backend.reader.search({ q: "cake orders", types: ["Plan"] });
    assert.deepEqual(plans.nodes.map((n) => n.properties["job_id"]), ["p-3"]);
  });
});
