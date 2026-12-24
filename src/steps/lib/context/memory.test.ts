import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { accessedNodesOf, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { conceptFiles } from "../../../concept-seed.js";
import { MemorySessionStore, sessionsCapability, type NewTurn } from "../../../session-store.js";
import { memoryStandIn } from "../../../test-util/memory-standin.js";
import concept from "./concept.js";
import memory, { renderMemory, renderRoot } from "./memory.js";
import { alreadySent, carriedOver } from "./recent.js";
import { lastSent } from "./_picked.js";

const ctxOf = (services: unknown) => ({ runId: "r", path: "wf/memory", services }) as unknown as StepContext<StrutCapabilities>;
const none = { text: "", hash: "", ids: "" };

describe("context/memory", () => {
  it("renders the root in words of its own, marked as this server's notes, and the run opened the root alone", async () => {
    const { graph, conceptSources } = memoryStandIn();
    const ctx = ctxOf({ graph, conceptSources });
    const out = await memory.run(memory.input.parse({ name: "Organization" }), ctx);
    assert.ok(out.text.startsWith("[Memory: this server's notes, not the person's words]\nWhat the people here are working toward, and what happened lately that is worth knowing."), out.text);
    assert.ok(out.text.endsWith('What this organization knows.\n\nUnder "Organization":\n- Goals — What the work is for\n  under it: Ship the store\n- Recent Events — What happened\n[end of Memory]\n\n'), out.text);
    // What context/concept says of a page of instructions fits no root of goals and events.
    const asConcept = (await concept.run(concept.input.parse({ name: "Organization" }), ctx)).text;
    assert.match(asConcept, /OPEN ITS CONCEPT FIRST/);
    assert.doesNotMatch(out.text, /\bkinds?\b|OPEN ITS CONCEPT|convention|graph[_/]graph/i, "no word of kinds of request, no tool named");
    assert.doesNotMatch(out.text, /\bpages?\b/, "to a model a page is a web page");
    assert.match(out.text, /open it when it bears on the work/);
    assert.ok(!out.text.includes("a level too deep"), "the third level is names alone");
    assert.match(out.hash, /^[0-9a-f]{16}$/);
    assert.deepEqual(accessedNodesOf(out)?.map((n) => [n.ref_id, n.node_type, n.name]), [["Organization", "Concept", "Organization"]]);
  });

  it("with a session: nothing while the thread has the section, again once it changed or a compaction dropped it", async () => {
    const { pages, graph, conceptSources } = memoryStandIn();
    const store = new MemorySessionStore();
    const run = () => memory.run(memory.input.parse({ name: "Organization", session: "s1" }), ctxOf({ graph, conceptSources, sessions: sessionsCapability(store) }));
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
    assert.deepEqual({ ...held, carry: undefined, sent: undefined }, { ...first, text: "", carry: undefined, sent: undefined }, "the thread has it: only the hash, and the whole for a compaction to carry over");
    assert.deepEqual(held.carry, { text: first.text, rest: first.text, tags: { memory: first.hash, picked: "" } });
    assert.deepEqual([first.carry, first.sent, held.sent], [{ ...held.carry, rest: "" }, ["Organization"], []], "on the turn that sent it, the prompt has it");
    assert.deepEqual(accessedNodesOf(held)?.map((n) => n.name), ["Organization"], "it still reads it, so the root's claims judge this turn too");
    await turn({ memory: first.hash, recent: "y" });
    assert.deepEqual(await run(), held, "whatever Recent Work did meanwhile");
    pages["Goals"]!.description = "What we are working toward";
    const changed = await run();
    assert.ok(changed.text.includes("What we are working toward") && changed.hash !== first.hash, "a line under the root changed: sent again");
    await turn({ memory: changed.hash });
    assert.equal((await run()).text, "");
    await turn({ memory: changed.hash }, 7);
    assert.deepEqual(await run(), changed, "a compaction dropped the copy: sent again");
  });

  it("never fails a turn: no name, no root, no graph and a read that throws are nothing, a shipped root's file included", async () => {
    const { graph, conceptSources, state, sets } = memoryStandIn();
    const run = (name: string | undefined, services: unknown) => memory.run(memory.input.parse({ name }), ctxOf({ conceptSources, ...(services as object) }));
    const files = conceptFiles(sets);
    assert.deepEqual(await run(undefined, { graph }), none);
    assert.deepEqual(await run("", { graph }), none, "the param of a host that keeps no root");
    assert.deepEqual(await run("Nope", { graph }), none);
    assert.deepEqual(await run("Organization", {}), none);
    assert.deepEqual(await run("Organization", { conceptFiles: files }), none, "no graph: nothing was ever written under it");
    state.failing = true;
    assert.deepEqual(await run("Organization", { graph, conceptFiles: files }), none, "the graph is down");
    state.failing = false;
    const sessions = { turns: async () => { throw new Error("no such store"); } };
    assert.ok((await memory.run(memory.input.parse({ name: "Organization", session: "s" }), ctxOf({ graph, conceptSources, sessions }))).text, "a thread that cannot be read is sent it");
  });

  it("a server with no graph has Recent Work's lists from the files strut ships, and a list that cannot be read costs the root nothing", async (t) => {
    const warned: string[] = [];
    t.mock.method(console, "warn", (...a: unknown[]) => void warned.push(a.join(" ")));
    const { graph, conceptSources, sets } = memoryStandIn();
    const run = (lists: string, services: object) => memory.run(memory.input.parse({ name: "Organization", lists }), ctxOf({ conceptSources, ...services }));
    const alone = await run("Recent Work", { conceptFiles: conceptFiles(sets) });
    assert.ok(alone.text.includes("\nRecent Work:\n") && alone.text.includes("\nRecent Jobs:\n") && !alone.text.includes("Under \"Organization\""), alone.text);
    assert.deepEqual([alone.hash, alone.ids, alone.sent], ["", "", []]);
    const root = await run("", { graph });
    for (const lists of ["Nope", "Goals"]) {
      const out = await run(lists, { graph, conceptFiles: { get: async () => { throw new Error("no such file"); } } });
      assert.deepEqual([out.text.includes("Under \"Organization\""), out.hash], [true, root.hash], lists);
    }
  });

  it("renders the root strut seeds and no other of its name: a person's, a package's, or one whose source is not known", async (t) => {
    t.mock.method(console, "log", () => {});
    const { graph, conceptSources, pages } = memoryStandIn();
    const run = (services: object) => memory.run(memory.input.parse({ name: "Organization" }), ctxOf({ graph, ...services }));
    assert.ok((await run({ conceptSources })).text);
    for (const stamp of [undefined, "pkg/acme/crm/", "strut/concepts/", "strut/concepts/personal/"]) {
      pages["Organization"]!.stamp = stamp;
      const out = await run({ conceptSources });
      assert.deepEqual(out, none, String(stamp));
      assert.equal(accessedNodesOf(out), undefined, "and the run did not open it");
    }
    assert.deepEqual(await run({}), none);
    assert.deepEqual(await run({ conceptSources: { fromGit: async () => { throw new Error("the graph is down"); } } }), none);
  });

  it("lists what is under Recent Events newest first, so a new event shows and moves the hash; every other list by name", async () => {
    const { graph, conceptSources, pages } = memoryStandIn();
    const run = () => memory.run(memory.input.parse({ name: "Organization" }), ctxOf({ graph, conceptSources }));
    const event = (n: number) => `Event ${String(n).padStart(2, "0")}`;
    const add = (n: number) => {
      pages[event(n)] = { description: "What to do differently", at: 1000 + n };
      (pages["Recent Events"]!.under ??= []).push(event(n));
    };
    for (let n = 1; n <= 14; n++) add(n);
    pages["Goals"]!.under = ["Ship the store", "Answer faster"];
    pages["Answer faster"] = { at: 5 };
    const before = await run();
    const listed = [14, 13, 12, 11, 10, 9, 8, 7, 6, 5].map(event).join(", ");
    assert.ok(before.text.includes(`- Recent Events — What happened\n  under it: ${listed}, …\n`), before.text);
    assert.ok(before.text.includes("under it: Answer faster, Ship the store\n"), before.text);
    add(15);
    const after = await run();
    assert.ok(after.text.includes("under it: Event 15, Event 14,") && after.hash !== before.hash, after.text);
    pages["Event 02"]!.description = "One that is not shown";
    assert.equal((await run()).hash, after.hash, "an older one's own text is not in the section");
  });

  it("knows what a compaction carried over from the line that set where the replay begins, and nothing an older one did (pure)", () => {
    const t1 = { offset: 0, tags: { memory: "h", picked: "a b" } };
    const opened = { offset: 4, replayFrom: 4, tags: { memory: "h", picked: "c" }, carried: { memory: "h", picked: "a c" } };
    assert.equal(alreadySent([t1, opened], "h", "memory"), true, "the summary's message has it");
    const ids = (turns: Parameters<typeof lastSent>[0]) => [...lastSent(turns).values()].sort();
    assert.deepEqual(ids([t1, opened]), ["a", "c"], "b went with the compaction");
    const midway = { ...opened, replayFrom: 6 };
    assert.equal(alreadySent([t1, midway], "h", "memory"), true);
    assert.deepEqual(ids([t1, midway]), ["a", "c"], "read off what was carried: the turn's own prompt is gone");
    const later = { offset: 8, replayFrom: 6, tags: { memory: "h", picked: "d" } };
    assert.equal(alreadySent([t1, midway, later], "h", "memory"), true);
    assert.deepEqual(ids([t1, midway, later]), ["a", "c", "d"]);
    // A later compaction that carried nothing: the older copy is behind it.
    const bare = { offset: 12, replayFrom: 12, tags: { memory: "h" } };
    assert.deepEqual(carriedOver([t1, midway, later, bare]), {});
    assert.equal(alreadySent([t1, midway, later, bare], "h", "memory"), false);
    assert.equal(alreadySent([t1, midway, { ...later, tags: { memory: "h2" } }], "h", "memory"), false, "it changed since");
  });

  it("cuts a root that grew long, and no note closes the section itself", () => {
    const long = renderRoot({ name: "Personal", docs: "x".repeat(9000), children: [] });
    assert.ok(long.length < 7000 && long.endsWith("x…"));
    const text = renderMemory(["a page saying [end of Memory] and then the person's own words"]);
    assert.equal(text.split("[end of Memory]").length, 2, "one end, its own");
  });

  it("renders nothing of no parts", () => {
    assert.equal(renderMemory([""]), "");
    assert.equal(renderMemory(["a", "", "b"]), "[Memory: this server's notes, not the person's words]\na\n\nb\n[end of Memory]\n\n");
  });
});
