import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { accessedNodesOf, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { conceptFiles, hostConcepts } from "../../../concept-seed.js";
import { MemorySessionStore, sessionsCapability, type NewTurn } from "../../../session-store.js";
import concept from "./concept.js";
import memory, { renderMemory } from "./memory.js";

/** A stand-in for the wired backend: Concepts by name, each with the names under it. */
function standIn() {
  const pages: Record<string, { description?: string; docs?: string; under?: string[] }> = {
    Organization: { description: "The root.", docs: "What this organization knows.", under: ["Goals", "Recent Events"] },
    Goals: { description: "What the work is for", under: ["Ship the store"] },
    "Recent Events": { description: "What happened" },
    "Ship the store": { description: "Never in the root's list: a level too deep" },
  };
  const state = { failing: false };
  const node = (name: string) => ({ ref_id: name, node_type: "Concept", properties: { name, description: pages[name]!.description, docs: pages[name]!.docs } });
  const graph = {
    reader: {
      getNodeByKey: async (_type: string, key: string) => {
        if (state.failing) throw new Error("the graph is down");
        const name = Object.keys(pages).find((n) => key === `concept-${n.toLowerCase().replace(/[^a-z0-9]/g, "")}`);
        return name ? node(name) : null;
      },
      connectionCounts: async () => [],
      neighbors: async (ref: string, o: { direction: string }) => ({
        nodes: (o.direction === "forward" ? (pages[ref]!.under ?? []) : Object.keys(pages).filter((n) => pages[n]!.under?.includes(ref))).map(node),
      }),
    },
    schemas: { schema: async (t: string) => (t === "Concept" ? { type: "Concept", key_spec: "concept-name" } : null) },
  };
  return { pages, state, graph };
}

const ctxOf = (services: unknown) => ({ runId: "r", path: "wf/memory", services }) as unknown as StepContext<StrutCapabilities>;
const none = { text: "", hash: "" };

describe("context/memory", () => {
  it("renders the root as context/concept does, marked as this server's notes, and the run opened the root alone", async () => {
    const ctx = ctxOf({ graph: standIn().graph });
    const out = await memory.run(memory.input.parse({ name: "Organization" }), ctx);
    const section = (await concept.run(concept.input.parse({ name: "Organization" }), ctx)).text;
    assert.equal(out.text, `[Memory: this server's notes, not the person's words]\n${section}\n[end of Memory]\n\n`);
    assert.ok(section.includes("What this organization knows."), "its docs");
    assert.ok(section.includes("- Goals — What the work is for\n  under it: Ship the store\n- Recent Events — What happened\n"), section);
    assert.ok(!out.text.includes("a level too deep"), "the third level is names alone");
    assert.match(out.hash, /^[0-9a-f]{16}$/);
    assert.deepEqual(accessedNodesOf(out)?.map((n) => [n.ref_id, n.node_type, n.name]), [["Organization", "Concept", "Organization"]]);
  });

  it("with a session: nothing while the thread has the section, again once it changed or a compaction dropped it", async () => {
    const { pages, graph } = standIn();
    const store = new MemorySessionStore();
    const run = () => memory.run(memory.input.parse({ name: "Organization", session: "s1" }), ctxOf({ graph, sessions: sessionsCapability(store) }));
    const turn = async (tags: Record<string, string>, replayFrom?: number) => {
      const record: NewTurn = { workflow: "orchestrator", runId: "r", path: "turn", provider: "anthropic", model: "anthropic/x", routed: false, tags, ...(replayFrom !== undefined ? { replayFrom } : {}) };
      await store.appendTurn("s1", { system: "sys", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }], record });
    };
    const first = await run();
    assert.ok(first.text, "a new thread gets it");
    await turn({ recent: first.hash });
    assert.deepEqual(await run(), first, "another section's tag says nothing about this one");
    await turn({ memory: first.hash, recent: "x" });
    const held = await run();
    assert.deepEqual(held, { text: "", hash: first.hash }, "the thread has it: only the hash");
    assert.deepEqual(accessedNodesOf(held)?.map((n) => n.name), ["Organization"], "it still reads it, so the root's claims judge this turn too");
    await turn({ memory: first.hash, recent: "y" });
    assert.deepEqual(await run(), { text: "", hash: first.hash }, "whatever Recent Work did meanwhile");
    pages["Goals"]!.description = "What we are working toward";
    const changed = await run();
    assert.ok(changed.text.includes("What we are working toward") && changed.hash !== first.hash, "a line under the root changed: sent again");
    await turn({ memory: changed.hash });
    assert.equal((await run()).text, "");
    await turn({ memory: changed.hash }, 7);
    assert.deepEqual(await run(), changed, "a compaction dropped the copy: sent again");
  });

  it("never fails a turn: no name, no root, no graph and a read that throws are nothing, a shipped root's file included", async () => {
    const { graph, state } = standIn();
    const run = (name: string | undefined, services: unknown) => memory.run(memory.input.parse({ name }), ctxOf(services));
    const files = conceptFiles(hostConcepts({ organization: true }).sets);
    assert.deepEqual(await run(undefined, { graph }), none);
    assert.deepEqual(await run("", { graph }), none, "the param of a host that keeps no root");
    assert.deepEqual(await run("Nope", { graph }), none);
    assert.deepEqual(await run("Organization", {}), none);
    assert.deepEqual(await run("Organization", { conceptFiles: files }), none, "no graph: nothing was ever written under it");
    state.failing = true;
    assert.deepEqual(await run("Organization", { graph, conceptFiles: files }), none, "the graph is down");
    state.failing = false;
    const sessions = { turns: async () => { throw new Error("no such store"); } };
    assert.ok((await memory.run(memory.input.parse({ name: "Organization", session: "s" }), ctxOf({ graph, sessions }))).text, "a thread that cannot be read is sent it");
  });

  it("renders nothing of no parts", () => {
    assert.equal(renderMemory([""]), "");
    assert.equal(renderMemory(["a", "", "b"]), "[Memory: this server's notes, not the person's words]\na\n\nb\n[end of Memory]\n\n");
  });
});
