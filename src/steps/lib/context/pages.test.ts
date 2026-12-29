/**
 * `context/pages` with Google's Decisions API played, over a stand-in graph:
 * no real model. Over a real one, with the pages strut ships, it is
 * graph/pages-picked.test.ts's.
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { accessedNodesOf, usageOf, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { MemorySessionStore, sessionsCapability, type NewTurn } from "../../../session-store.js";
import { decisions, type Decider } from "../../../test-util/decisions.js";
import { memoryStandIn } from "../../../test-util/memory-standin.js";
import { setEnv } from "../../../test-util/public-door.js";
import pages, { PAGES } from "./pages.js";

const none = { text: "", ids: "" };
const LEAD = "These apply.\n\n";

describe("context/pages", () => {
  let played: ReturnType<typeof decisions> | undefined;
  let restoreEnv: () => void;
  before(() => void (restoreEnv = setEnv({ GOOGLE_GENERATIVE_AI_BASE_URL: undefined, GOOGLE_API_KEY: undefined, TYPESAFE_AI_API_KEY: undefined, STRUT_MODELS: undefined })));
  after(() => restoreEnv());
  afterEach(() => {
    played?.restore();
    played = undefined;
  });

  /** A handbook of a few pages, one of them two levels down. */
  const handbook = () => {
    const s = memoryStandIn();
    Object.assign(s.pages, {
      Handbook: { description: "How we work.", docs: "HANDBOOK DOCS.", under: ["Refunds", "Shipping", "Tone"] },
      Refunds: { description: "Read before a refund.", docs: "REFUND DOCS." },
      Shipping: { description: "How parcels go out.", docs: "SHIPPING DOCS.", under: ["Customs"] },
      Customs: { description: "Papers for a parcel abroad.", docs: "CUSTOMS DOCS." },
      Tone: { description: "How we write.", docs: "TONE DOCS." },
    });
    return s;
  };
  const start = (d: Decider, s = handbook()) => {
    played = decisions(d);
    const run = (cfg: Record<string, unknown> = {}, services: Record<string, unknown> = {}) =>
      pages.run(pages.input.parse({ under: "Handbook", message: "send it back to Norway", lead: LEAD, maxMs: 30_000, ...cfg }), {
        runId: "r",
        path: "wf/pages",
        services: { graph: s.graph, secrets: { get: async (k: string) => (k === "GOOGLE_API_KEY" ? "g" : undefined) }, ...services },
      } as unknown as StepContext<StrutCapabilities>);
    return { ...s, run, asked: played.asked };
  };
  const names = (out: { kept?: Array<{ name: string }> }) => out.kept?.map((k) => k.name);
  const askedOf = (call: { state: any }) => call.state.candidates.map((c: any) => c.name);
  const opened = (out: object) => accessedNodesOf(out)?.map((n) => n.name);

  it("judges every page under the one named, at any depth, in one call, and hands over the ones that apply in full", async () => {
    const { run, asked } = start({ relevant: { Refunds: 0.8, Customs: 0.95, Tone: 0.69 } });
    const out = await run();
    assert.equal(asked.length, 1);
    assert.deepEqual(askedOf(asked[0]!), ["Refunds", "Shipping", "Tone", "Customs"], "never the page itself");
    assert.equal(asked[0]!.state.goal, "send it back to Norway");
    assert.ok(asked[0]!.state.candidates.every((c: any) => c.snippet), "by its description");
    assert.ok(out.text.startsWith(`${LEAD}Knowledge on this server — the "Customs" Concept`), "the most relevant first");
    assert.match(out.text, /CUSTOMS DOCS\.[^]*the "Refunds" Concept[^]*REFUND DOCS\.$/);
    assert.doesNotMatch(out.text, /TONE DOCS|SHIPPING DOCS|HANDBOOK DOCS|"Tone"/);
    assert.equal(out.judged, 4);
    assert.deepEqual(out.kept, [{ ref_id: "Customs", name: "Customs", relevance: 0.95 }, { ref_id: "Refunds", name: "Refunds", relevance: 0.8 }]);
    assert.deepEqual(out.sent, ["Customs", "Refunds"]);
    assert.deepEqual(opened(out), ["Customs", "Refunds"], "opened as if it had read them");
    assert.equal(out.ids.split(" ").length, 2);
    assert.deepEqual([usageOf(out)?.modelCalls, out.usage?.inputTokens, out.cost! > 0], [1, 1000, true], "what the judging spent is the step's");
  });

  it("renders nothing, and asks nothing, without a Concept or a message, or with no such Concept", async () => {
    const { run, asked } = start({ relevant: { Refunds: 1 } });
    for (const cfg of [{ under: undefined }, { under: "" }, { message: undefined }, { message: " \n" }, { under: "Nope" }, { under: "Tone" }]) {
      const { judged, kept, sent, ...out } = await run(cfg);
      assert.deepEqual(out, none, JSON.stringify(cfg));
      assert.ok(!judged && !kept?.length && !sent?.length);
    }
    assert.equal(asked.length, 0);
  });

  it("leaves out what the turn has, and still judges what is under it", async () => {
    const { run, asked } = start({ relevant: { Shipping: 1, Customs: 0.9 } });
    const out = await run({ have: [null, " shipping "] });
    assert.deepEqual(askedOf(asked[0]!), ["Refunds", "Tone", "Customs"]);
    assert.deepEqual([names(out), out.judged], [["Customs"], 3]);
  });

  it("gives the text of the most relevant, a line to each other that applies, and says when a page is cut", async () => {
    const { run, pages: tree } = start({ relevant: { Refunds: 0.8, Shipping: 0.75, Customs: 0.95, Tone: 0.9 } });
    tree["Tone"]!.docs = undefined;
    tree["Refunds"]!.docs = "R".repeat(50);
    const out = await run({ pages: 2, max: 40 });
    assert.match(out.text, /CUSTOMS DOCS\./);
    assert.ok(out.text.includes(`${"R".repeat(40)}…\n\n(That is the start of "Refunds", 40 of its 50 characters: open the Concept for the rest.)`), out.text);
    assert.ok(out.text.endsWith('with graph_graph_get({ node_type: "Concept", name: "<name>" }):\n- Tone — How we write.\n- Shipping — How parcels go out.'), "one with no text is a line, and takes no other's place");
    assert.deepEqual([out.sent, opened(out)], [["Customs", "Refunds"], ["Customs", "Refunds"]], "a line opens nothing");
    assert.doesNotMatch((await run({ pages: 0 })).text, /DOCS/);
  });

  it("sends a large tree in batches, together, and one that fails or is late takes its own pages alone", async () => {
    const s = handbook();
    const many = Array.from({ length: 230 }, (_, i) => `Page ${String(i).padStart(3, "0")}`);
    for (const name of many) s.pages[name] = { description: `About ${name}.`, docs: `${name} DOCS.` };
    s.pages["Handbook"]!.under = many;
    const t0 = Date.now();
    const relevant = { "Page 050": 0.9, "Page 150": 0.95, "Page 220": 0.8 };
    const { run, asked } = start({ relevant, delayMs: 300 }, s);
    const out = await run();
    assert.ok(Date.now() - t0 < 800, "together, not one after another");
    assert.deepEqual(asked.map((a) => a.state.candidates.length), [100, 100, 30]);
    assert.deepEqual([names(out), out.judged, usageOf(out)?.modelCalls], [["Page 150", "Page 050", "Page 220"], 230, 3]);
    played!.restore();
    const refused = await start({ relevant, status: (n) => (n.includes("Page 150") ? 400 : undefined) }, s).run();
    assert.deepEqual([names(refused), refused.judged, usageOf(refused)?.modelCalls], [["Page 050", "Page 220"], 230, 2]);
    played!.restore();
    const late = await start({ relevant, delayMs: (n) => (n.includes("Page 050") ? 5000 : 0) }, s).run({ maxMs: 1500 });
    assert.deepEqual(names(late), ["Page 150", "Page 220"]);
  });

  it("past the ceiling, judges the top levels, then only what is under a page that applies", async () => {
    const s = handbook();
    const sections = Array.from({ length: 30 }, (_, i) => `Section ${i}`);
    s.pages["Handbook"]!.under = ["Shipping", ...sections];
    for (const name of sections) {
      s.pages[name] = { description: "A section.", docs: "SECTION DOCS.", under: Array.from({ length: 40 }, (_, i) => `${name}, page ${i}`) };
      for (const under of s.pages[name]!.under!) s.pages[under] = { description: "A page.", docs: `${under} DOCS.` };
    }
    s.pages["Section 7, page 3"]!.under = ["The clause"];
    s.pages["The clause"] = { description: "Three levels down.", docs: "CLAUSE DOCS." };
    assert.ok(30 * 40 > PAGES.ceiling);
    const { run, asked } = start({ relevant: { "Section 7": 0.9, "Section 7, page 3": 0.8, "Section 9, page 1": 1, "The clause": 0.95, "Customs": 0.85 } }, s);
    const out = await run({ have: ["Shipping"] });
    assert.deepEqual(asked.map((a) => a.state.candidates.length), [30, 41, 1], "the sections; what is under the one that applies and the one the turn has; and under that");
    assert.deepEqual([names(out), out.judged], [["The clause", "Section 7", "Customs", "Section 7, page 3"], 72]);
    assert.match(out.text, /CLAUSE DOCS\./);
    s.pages["Handbook"]!.under = Object.keys(s.pages).filter((n) => n.includes(", page "));
    const wide = await run();
    assert.deepEqual([names(wide), wide.judged], [["Section 9, page 1", "The clause", "Section 7, page 3"], PAGES.ceiling + 1], "one level alone past it: as many as it takes, and what is under those that apply");
  });

  it("goes round a loop, and a page in two places, once", async () => {
    const s = handbook();
    s.pages["Customs"]!.under = ["Handbook", "Shipping", "Refunds"];
    const { run, asked } = start({ relevant: { Customs: 1 } }, s);
    assert.equal((await run()).judged, 4);
    assert.equal(asked.length, 1);
  });

  it("with a session: a page once, until it changed or a compaction dropped it; `carry` is the whole either way", async () => {
    const { run: raw, pages: tree, asked } = start({ relevant: { Refunds: 0.8, Customs: 0.95 } });
    const store = new MemorySessionStore();
    const run = (cfg: Record<string, unknown> = {}) => raw({ session: "s1", ...cfg }, { sessions: sessionsCapability(store) });
    const turn = async (tags: Record<string, string>, more: Partial<NewTurn> = {}) => {
      const record: NewTurn = { workflow: "job", runId: "r", path: "work", provider: "anthropic", model: "anthropic/x", routed: false, tags, ...more };
      await store.appendTurn("s1", { system: "sys", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }], record });
    };
    const first = await run();
    assert.deepEqual(first.carry, { text: first.text, rest: "", tags: { pages: first.ids } }, "on the turn that sent it, the prompt has it");
    await turn({ pages: first.ids }, { exchange: { said: "a parcel to Oslo", answered: "Which one?" } });
    const held = await run({ message: "the blue one" });
    assert.match(asked.at(-1)!.state.goal, /^the blue one\n[^]*a parcel to Oslo\n[^]*Which one\?$/, "a short message is judged with the exchange before it");
    assert.deepEqual([held.text, held.ids, held.sent], ["", "", []]);
    assert.deepEqual(held.carry, { text: first.text, rest: first.text, tags: { pages: first.ids } });
    assert.deepEqual(opened(held), ["Customs", "Refunds"], "it still goes by them");
    await turn({ pages: "" });
    const listed = await run({ pages: 1 });
    assert.equal(listed.text, "", "one it has whole is not listed");
    tree["Refunds"]!.docs = "REFUND DOCS, changed.";
    const changed = await run();
    assert.ok(changed.text.includes("REFUND DOCS, changed.") && !changed.text.includes("CUSTOMS DOCS"), changed.text);
    assert.ok(changed.carry!.text.includes("CUSTOMS DOCS") && changed.carry!.rest.includes("CUSTOMS DOCS") && !changed.carry!.rest.includes("REFUND DOCS"));
    await turn({ pages: changed.ids }, { replayFrom: 4 });
    assert.deepEqual(names(await run()), ["Customs", "Refunds"]);
    assert.ok((await run()).text.includes("CUSTOMS DOCS"), "a compaction dropped its copy");
    await turn({ pages: "" }, { replayFrom: 6, carried: { pages: first.ids } });
    tree["Refunds"]!.docs = "REFUND DOCS.";
    assert.equal((await run()).text, "", "what a compaction carried over is there");
  });

  it("a page first listed comes whole once it is among the most relevant", async () => {
    const { run: raw } = start({ relevant: { Refunds: 0.8, Customs: 0.95 } });
    const store = new MemorySessionStore();
    const run = (cfg: Record<string, unknown>) => raw({ session: "s1", ...cfg }, { sessions: sessionsCapability(store) });
    const one = await run({ pages: 1 });
    await store.appendTurn("s1", { system: "sys", messages: [{ role: "user", content: "hi" }], record: { workflow: "job", runId: "r", path: "work", provider: "anthropic", model: "anthropic/x", routed: false, tags: { pages: one.ids } } });
    const two = await run({ pages: 2 });
    assert.ok(two.text.includes("REFUND DOCS.") && !two.text.includes("CUSTOMS DOCS."), two.text);
  });

  it("never fails the run: no decision model, no graph, a graph or a model that fails is nothing", async () => {
    const { run, state, asked } = start({ relevant: { Refunds: 1 } });
    assert.deepEqual(await run({}, { secrets: { get: async () => undefined } }), none, "no model in reach");
    assert.deepEqual(await run({}, { graph: undefined }), none);
    state.failing = true;
    assert.deepEqual(await run(), none);
    state.failing = false;
    assert.equal(asked.length, 0);
    assert.match((await run({}, { sessions: { turns: async () => { throw new Error("no store"); } }, session: "s1" })).text, /REFUND DOCS/);
    played!.restore();
    const down = await start({ relevant: { Refunds: 1 }, status: 400 }).run();
    assert.deepEqual([down.text, down.ids, down.kept, down.judged, down.cost], ["", "", [], 4, undefined], "asked, and none answered");
  });

  it("holds the run no longer than `maxMs`", async () => {
    const { run, graph } = start({ relevant: { Refunds: 1 }, delayMs: 5000 });
    const took = async (cfg: Record<string, unknown>) => {
      const t0 = Date.now();
      const out = await run(cfg);
      assert.deepEqual([out.text, out.ids], ["", ""]);
      return Date.now() - t0;
    };
    assert.ok((await took({ maxMs: 200 })) < 700, "a slow model");
    graph.reader.outgoing = () => new Promise(() => {});
    assert.ok((await took({ maxMs: 200 })) < 700, "a slow graph");
  });
});
