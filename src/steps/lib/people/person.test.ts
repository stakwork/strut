/**
 * `people/person`: the graph's Person for an actor, made once and named as
 * strut names them, on the wired backend (`ctx.services.graph`), on both
 * engines.
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { StepContext } from "../../../core.js";
import type { GraphBackend } from "../../../graph/backend.js";
import { seedStrutDomain } from "../../../graph/schema-seed.js";
import { nodeCount, testBackends } from "../../../graph/test-util.js";
import { personNode } from "../../../graph/projector.js";
import step from "./person.js";

/** As the runner calls a step: its input parsed first. */
const run = (cfg: unknown, ctx: StepContext) => step.run(step.input.parse(cfg), ctx);
const names = (known: Record<string, string>) => ({
  names: async (actors: readonly string[]) => Object.fromEntries(actors.map((a) => [a, known[a] ? { name: known[a] } : {}])),
});

for (const tb of testBackends()) describe(`people/person on ${tb.name}`, { skip: tb.skip }, () => {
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

  it("gives the Person for an actor, made once and named as strut names them", async () => {
    const ctx = { services: { graph: backend, people: names({ "ada-c1": "Ada Park" }) } } as unknown as StepContext;
    const first = await run({ actor: "ada-c1" }, ctx);
    assert.ok(first.ref_id);
    assert.equal((await run({ actor: " ada-c1 " }, ctx)).ref_id, first.ref_id, "the same Person, the actor trimmed");
    assert.equal(await personNode(backend, "ada-c1"), first.ref_id, "the projector's Person too");
    assert.equal(await nodeCount(backend, "Person"), 1);
    const [row] = await backend.query(`MATCH ${backend.dialect.node("p", "Person")} RETURN p.name AS name, p.actor AS actor`);
    assert.deepEqual([row!["name"], row!["actor"]], ["Ada Park", "ada-c1"]);
  });

  it("names a Person by the actor when strut keeps no name", async () => {
    const ctx = { services: { graph: backend } } as unknown as StepContext;
    const { ref_id } = await run({ actor: "ben-c2" }, ctx);
    const [row] = await backend.query(`MATCH ${backend.dialect.node("p", "Person", { ref_id: "$r" })} RETURN p.name AS name`, { r: ref_id });
    assert.equal(row!["name"], "ben-c2");
  });

  it("refuses an empty actor", () => {
    assert.throws(() => step.input.parse({ actor: "  " }));
  });

  it("gives the Person of whoever linked an account, the same one as for their actor", async () => {
    const KEY = `02${"ab".repeat(32)}`;
    const reader = { ...names({ "ada-c1": "Ada Park" }), linkedActor: async (a: string) => (a === `sphinx:${KEY}` ? "ada-c1" : undefined) };
    const ctx = { services: { graph: backend, people: reader } } as unknown as StepContext;
    const byAccount = await run({ account: `sphinx:${KEY}` }, ctx);
    assert.ok(byAccount.ref_id);
    assert.equal((await run({ actor: "ada-c1" }, ctx)).ref_id, byAccount.ref_id);
    // Nobody linked it: no one's, and no Person made for it.
    assert.deepEqual(await run({ account: `sphinx:03${"cd".repeat(32)}` }, ctx), { ref_id: null });
    assert.equal(await nodeCount(backend, "Person"), 1);
  });

  it("finds no one by account on a reader that keeps links to itself (a visitor's)", async () => {
    const ctx = { services: { graph: backend, people: names({}) } } as unknown as StepContext;
    assert.deepEqual(await run({ account: `sphinx:02${"ab".repeat(32)}` }, ctx), { ref_id: null });
    assert.equal(await nodeCount(backend, "Person"), 0);
  });

  it("takes actor or account, one of them", async () => {
    const ctx = { services: { graph: backend } } as unknown as StepContext;
    await assert.rejects(run({}, ctx), /actor or account/);
    await assert.rejects(run({ actor: "ada-c1", account: "sphinx:x" }, ctx), /actor or account/);
  });
});
