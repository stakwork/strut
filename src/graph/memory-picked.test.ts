/**
 * The part of a server's memory picked for one message (`_picked.ts`), over
 * a graph of its own on both engines, with Google's Decisions API played: no
 * real model. The walk itself is steps/lib/graph/walk.test.ts's.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { accessedNodesOf, usageOf, type StepContext } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import { MEMORY_CONCEPTS, ORGANIZATION_CONCEPTS, SHIPPED_CONCEPTS, seedConcepts } from "../concept-seed.js";
import { createConceptSources } from "../concept-sources.js";
import type { GraphBackend } from "./backend.js";
import { seedStrutDomain } from "./schema-seed.js";
import { nodeCount, testBackends } from "./test-util.js";
import { MemorySessionStore, sessionsCapability, type NewTurn } from "../session-store.js";
import { setEnv } from "../test-util/public-door.js";
import { gist, kindWords, PICKED, pickedId, pickedLine, renderPicked, sentIds, type PickedItem } from "../steps/lib/context/_picked.js";
import memory from "../steps/lib/context/memory.js";

const store: PickedItem = { ref_id: "r-app", node_type: "StrutApp", title: "Store front", name: "store", text: "Where people buy", use: "Used by 4 people on 6 of the last 7 days", whose: "Ada Park's", at: Date.UTC(2026, 11, 20) };
const rule: PickedItem = { ref_id: "r-rule", node_type: "Concept", title: "Refunds", text: "How refunds work.", docs: "Refund within a day." };

describe("the lines of what was picked (pure)", () => {
  it("one line: what it is in plain words, its name, its one line, its use, whose, its date, its ref; what is not known left out", () => {
    assert.equal(pickedLine(store), '- app "Store front" (store): Where people buy. Used by 4 people on 6 of the last 7 days. (Ada Park\'s, 2026-12-20, ref r-app)');
    assert.equal(pickedLine({ ...store, use: undefined, whose: undefined, at: undefined }), '- app "Store front" (store): Where people buy. (ref r-app)');
    assert.equal(pickedLine({ ref_id: "x", node_type: "PullRequest", title: "Fix it" }), '- pull request "Fix it" (ref x)');
    assert.deepEqual(["StrutJob", "StrutWorkflow", "Concept", "Person", "Strutter", "web_page"].map(kindWords), ["job", "workflow", "Concept", "person", "strutter", "web page"]);
  });

  it("a line sent is not sent again, one whose text changed is; a page sent whole is not listed after, one listed comes whole when it is inlined", () => {
    const first = renderPicked([store, rule], new Set(["r-rule"]), new Set());
    assert.match(first.text, /^Picked for this message[^\n]*\n- app "Store front"[^\n]*\n\n- Concept "Refunds": How refunds work\. \(ref r-rule\), in full:\nRefund within a day\.$/);
    assert.equal(first.ids.length, 2);
    for (const id of first.ids) assert.match(id, /^[0-9a-f]{8}$/);
    const seen = new Set(first.ids);
    assert.deepEqual(renderPicked([store, rule], new Set(["r-rule"]), seen), { text: "", ids: [] });
    assert.deepEqual(renderPicked([store, rule], new Set(), seen), { text: "", ids: [] }, "given whole, not listed now");
    const used = renderPicked([{ ...store, use: "Used by nobody this week" }, rule], new Set(), seen);
    assert.ok(used.text.includes("Used by nobody this week") && used.ids.length === 1 && !seen.has(used.ids[0]!), "another text, another id");
    assert.equal(renderPicked([{ ...rule, docs: "Refund within a week." }], new Set(["r-rule"]), seen).ids.length, 1, "its docs changed");
    const listed = renderPicked([rule], new Set(), new Set());
    assert.deepEqual(listed.ids, [pickedId(rule, pickedLine(rule))]);
    assert.ok(renderPicked([rule], new Set(["r-rule"]), new Set(listed.ids)).text.includes("Refund within a day."));
  });

  it("reads the ids of the turns still replayed, and none of what a compaction dropped", () => {
    const turns = [{ offset: 0, tags: { picked: "a b" } }, { offset: 4, tags: { memory: "h" } }, { offset: 8, tags: { picked: "c" } }];
    assert.deepEqual([...sentIds(turns)], ["a", "b", "c"]);
    assert.deepEqual([...sentIds([...turns, { offset: 12, replayFrom: 8, tags: { picked: "d" } }])], ["c", "d"]);
    assert.deepEqual([...sentIds([])], []);
  });

  it("cuts a long message to its start and its end", () => {
    assert.equal(gist("  short ", 20), "short");
    const cut = gist(`Look at this log: ${"x".repeat(500)} why did it fail?`, 60);
    assert.ok(cut.startsWith("Look at this log:") && cut.endsWith("did it fail?") && cut.length <= 63, cut);
  });
});

// ── over a graph ────────────────────────────────────────────────────────────

interface Asked { state: any; questions: Record<string, any> }
interface Decider {
  /** By candidate name (an app's is its `name`); anything else is not relevant. */
  relevant: Record<string, number>;
  /** The name to expand next, hop by hop; none left: stop. */
  next?: string[];
  delayMs?: number;
  status?: number;
}

/** Google's Decisions API, played. */
function decisions(d: Decider): { asked: Asked[]; restore: () => void } {
  const asked: Asked[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const text = body.input.find((p: any) => p.type === "text").text;
    asked.push({ state: JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)), questions: body.questions });
    if (d.delayMs) await new Promise((r) => setTimeout(r, d.delayMs));
    if (d.status) return new Response("{}", { status: d.status });
    const want = d.next?.[asked.length - 1];
    const answers = Object.fromEntries(
      Object.entries(body.questions as Record<string, any>).map(([k, q]) => {
        if (q.type === "noul") {
          const name = /\((\w+) "(.*)"\) relevant/.exec(q.instructions)?.[2];
          return [k, { type: "noul", noul: name ? (d.relevant[name] ?? 0.1) : 0 }];
        }
        const keys = Object.keys(q.criteria);
        const pick = keys.find((o) => want && q.criteria[o].includes(`: ${want}`)) ?? "none";
        return [k, { type: "choice", choice: pick, probabilities: Object.fromEntries(keys.map((o) => [o, o === pick ? 1 : 0])) }];
      }),
    );
    return new Response(JSON.stringify({ answers, usage: { total_input_tokens: 1000, total_output_tokens: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { asked, restore: () => void (globalThis.fetch = real) };
}

for (const tb of testBackends()) describe(`context/memory picks for the message on ${tb.name}`, { skip: tb.skip }, () => {
  let b: GraphBackend;
  let refs: Record<string, string>;
  let played: ReturnType<typeof decisions> | undefined;
  let restoreEnv: () => void;
  before(async () => {
    b = await tb.open();
    restoreEnv = setEnv({ GOOGLE_GENERATIVE_AI_BASE_URL: undefined, GOOGLE_API_KEY: undefined, TYPESAFE_AI_API_KEY: undefined, STRUT_MODELS: undefined });
  });
  after(async () => {
    restoreEnv();
    await tb.close(b);
  });
  beforeEach(async () => {
    await tb.wipe(b);
    if (b.kind === "neo4j") await seedStrutDomain(b);
    refs = {};
    for (const o of await seedConcepts(b, [ORGANIZATION_CONCEPTS, MEMORY_CONCEPTS])) refs[o.name] = o.ref_id!;
    const add = async (key: string, type: string, data: Record<string, unknown>) => void (refs[key] = (await b.nodes.write({ type, data })).ref_id);
    const link = (source: string, edge: string, target: string) => b.edges.write({ edge, source_ref_id: refs[source]!, target_ref_id: refs[target]! });
    await add("goal", "Concept", { name: "Sell online", description: "The store pays for itself", docs: "GOAL DOCS: by summer." });
    await link("Goals", "PARENT_OF", "goal");
    await add("refunds", "Concept", { name: "Refunds", description: "How refunds work", docs: "REFUND DOCS: within a day." });
    await add("shipping", "Concept", { name: "Shipping", description: "How parcels go out", docs: "SHIPPING DOCS: by noon." });
    await link("goal", "PARENT_OF", "refunds");
    await link("goal", "PARENT_OF", "shipping");
    await add("ada", "Person", { name: "Ada Park", actor: "ada-c1" });
    await add("app", "StrutApp", { name: "checkout", title: "Checkout desk", description: "Where orders are paid", owner: "ada-c1" });
    await add("job", "StrutJob", { job_id: "j1", title: "Tidy the invoices", summary: "Sorted by month", started_at: 1766000000, last_used_at: 1766100000 });
    await link("ada", "STARTED", "job");
    await add("run", "StrutRun", { run_id: "run-1", workflow_name: "job", run_status: "success", started_at: 1766100000 });
  });
  afterEach(() => {
    played?.restore();
    played = undefined;
  });

  const ALL = { "Organization": 0.9, "Ada Park": 0.1, "checkout": 0.95, "Sell online": 0.9, "Refunds": 0.92, "Shipping": 0.8, "Tidy the invoices": 0.85 };
  const services = (extra: Record<string, unknown> = {}) => ({
    graph: b,
    conceptSources: createConceptSources({ graph: b, dataDir: "/nonexistent", own: SHIPPED_CONCEPTS }),
    people: { names: async (actors: readonly string[]) => Object.fromEntries(actors.map((a) => [a, a === "ada-c1" ? { name: "Ada Park" } : {}])) },
    secrets: { get: async (k: string) => (k === "GOOGLE_API_KEY" ? "g" : undefined) },
    ...extra,
  });
  const ctxOf = (s: unknown = services(), extra: Record<string, unknown> = {}) => ({ runId: "r", path: "wf/memory", actor: "ada-c1", services: s, ...extra }) as unknown as StepContext<StrutCapabilities>;
  const run = (cfg: Record<string, unknown> = {}, ctx = ctxOf()) => memory.run(memory.input.parse({ name: "Organization", message: "the checkout is broken", maxMs: 30_000, ...cfg }), ctx);
  const openedBy = (out: unknown) => (accessedNodesOf(out as object) ?? []).map((n) => [n.name, !!n.version]);

  it("starts from the root, the person and what the message finds, judged for that person; each thing kept is a line, the top pages come whole", async () => {
    played = decisions({ relevant: ALL, next: ["Organization", "Goals", "Sell online", "Ada Park"] });
    const people = await nodeCount(b, "Person");
    const out = await run({ inline: 1 });
    const [first] = played.asked;
    const seeds = first!.state.candidates.map((c: any) => c.name);
    assert.deepEqual(seeds.slice(0, 2), ["Organization", "Ada Park"]);
    assert.ok(seeds.includes("checkout"), seeds.join(", "));
    assert.equal(first!.state.goal, "the checkout is broken");
    assert.equal(first!.state.asked_by, "Ada Park", "the name, never the actor's id");

    const line = (name: string) => out.text.split("\n").find((l) => l.startsWith("- ") && l.includes(`"${name}"`));
    assert.match(line("Checkout desk")!, new RegExp(`^- app "Checkout desk" \\(checkout\\): Where orders are paid\\. \\(Ada Park's, \\d{4}-\\d\\d-\\d\\d, ref ${refs["app"]}\\)$`));
    assert.match(line("Tidy the invoices")!, new RegExp(`^- job "Tidy the invoices": Sorted by month\\. \\(started by Ada Park, 2025-12-18, ref ${refs["job"]}\\)$`));
    assert.match(line("Shipping")!, /^- Concept "Shipping": How parcels go out\. \(\d{4}-\d\d-\d\d, ref /);
    assert.equal(line("Ada Park"), undefined, "not kept, not a line");
    assert.equal(line("Organization"), undefined, "the root is the part always loaded, never a line");
    assert.ok(out.text.includes("REFUND DOCS") && !out.text.includes("SHIPPING DOCS") && !out.text.includes("GOAL DOCS"), "the most relevant page whole, the others a line");
    assert.deepEqual(openedBy(out), [["Organization", true], ["Refunds", true]], "opened at a version: the pages whose text it put in the prompt, and no other");
    assert.equal(out.ids.split(" ").length, 5);
    assert.ok(out.kept!.length >= 5 && out.hops! >= 4, JSON.stringify(out.kept));
    assert.equal(await nodeCount(b, "Person"), people, "no one is made by a read");
  });

  it("lists what is under Recent Events newest first, so a new event shows and moves the hash", async () => {
    const event = async (n: number) => {
      const { ref_id } = await b.nodes.write({ type: "Concept", data: { name: `Event ${String(n).padStart(2, "0")}`, docs: "What happened." } }, "create");
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: refs["Recent Events"]!, target_ref_id: ref_id });
      await new Promise((r) => setTimeout(r, 5));
    };
    for (let n = 1; n <= 12; n++) await event(n);
    const before = await run({ picked: false });
    assert.ok(before.text.includes("under it: Event 12, Event 11, Event 10, Event 09, Event 08, Event 07, Event 06, Event 05, Event 04, Event 03, …"), before.text);
    await event(13);
    const after = await run({ picked: false });
    assert.ok(after.text.includes("under it: Event 13, Event 12,") && after.hash !== before.hash, after.text);
  });

  it("renders nothing of a page a person has under the root's name", async (t) => {
    t.mock.method(console, "log", () => {});
    await tb.wipe(b);
    if (b.kind === "neo4j") await seedStrutDomain(b);
    await b.nodes.write({ type: "Concept", data: { name: "Organization", description: "Who we are", docs: "The charity we volunteer for." } }, "create");
    await seedConcepts(b, [ORGANIZATION_CONCEPTS, MEMORY_CONCEPTS]);
    const out = await run();
    assert.deepEqual([out.text, openedBy(out)], ["", []]);
  });

  it("what its decisions spent is the step's", async () => {
    played = decisions({ relevant: ALL, next: ["Organization"] });
    const out = await run();
    const spent = usageOf(out as object)!;
    assert.deepEqual([spent.modelCalls, spent.usage.inputTokens], [2, 2000]);
    assert.ok(spent.cost > 0 && spent.cost === out.cost, String(spent.cost));
    assert.match(out.model!, /^google\//);
  });

  it("only what the thread has not seen, across turns and after a compaction; a line that changed is sent again", async () => {
    const thread = new MemorySessionStore();
    const s = services({ sessions: sessionsCapability(thread) });
    const next = ["Organization", "Goals", "Sell online"];
    const go = async (relevant: Record<string, number>, cfg: Record<string, unknown> = {}) => {
      played?.restore();
      played = decisions({ relevant, next });
      return run({ session: "s1", inline: 1, ...cfg }, ctxOf(s));
    };
    const turn = async (out: { hash: string; ids: string }, replayFrom?: number) => {
      const record: NewTurn = { workflow: "orchestrator", runId: "r", path: "turn", provider: "anthropic", model: "anthropic/x", routed: false, tags: { memory: out.hash, picked: out.ids }, ...(replayFrom !== undefined ? { replayFrom } : {}) };
      await thread.appendTurn("s1", { system: "sys", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }], record });
    };
    const few = { "checkout": 0.95, "Refunds": 0.92 };
    const first = await go(few);
    assert.equal(first.ids.split(" ").length, 2);
    await turn(first);
    const again = await go(few);
    assert.deepEqual([again.text, again.ids, again.hash], ["", "", first.hash]);
    assert.deepEqual(again.carry, { text: first.text, tags: { memory: first.hash, picked: first.ids } }, "what a compaction must not drop: both parts whole, seen or not");
    assert.deepEqual(openedBy(again), [["Organization", true], ["Refunds", true]], "the thread still holds the page's text, so its claims judge this turn too");
    await turn(again);
    const more = await go({ ...few, "Shipping": 0.8 });
    assert.ok(more.text.includes('"Shipping"') && !more.text.includes("Checkout desk") && !more.text.includes("REFUND DOCS"), more.text);
    assert.ok(!more.text.includes('Under "Organization"'), "the root has not changed");
    await turn(more);
    await b.nodes.update(refs["app"]!, { set: { description: "Where orders are paid and refunded" } });
    const changed = await go(few);
    assert.ok(changed.text.includes("paid and refunded") && changed.ids.split(" ").length === 1, changed.text);
    await turn(changed);
    assert.equal((await go(few)).text, "", "seen in its new words");
    await turn({ hash: first.hash, ids: "" }, 8); // all before the last two turns was summarized away
    const after = await go({ ...few, "Shipping": 0.8 });
    assert.ok(after.text.includes("REFUND DOCS") && after.text.includes('"Shipping"'), "what the compaction dropped is sent again");
    // A turn that compacted midway carried what it had picked, and no more.
    const record: NewTurn = { workflow: "orchestrator", runId: "r", path: "turn", provider: "anthropic", model: "anthropic/x", routed: false, tags: { memory: after.hash, picked: after.ids }, carried: again.carry!.tags, replayFrom: 13 };
    await thread.appendTurn("s1", { system: "sys", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }], record });
    const next2 = await go({ ...few, "Shipping": 0.8 });
    assert.ok(!next2.text.includes("REFUND DOCS") && !next2.text.includes('Under "Organization"'), next2.text);
    assert.ok(next2.text.includes('"Shipping"'), "its line was in the prompt the compaction dropped");
  });

  it("holds a turn no longer than its time, with what was kept by then", async (t) => {
    const warned: string[] = [];
    t.mock.method(console, "warn", (...a: unknown[]) => void warned.push(a.join(" ")));
    played = decisions({ relevant: ALL, next: ["Organization", "Goals"], delayMs: 4000 });
    // The played endpoint ignores the abort, as a slow one would.
    const started = Date.now();
    const out = await run({ maxMs: 400 });
    assert.ok(Date.now() - started < 3500, `${Date.now() - started} ms`);
    assert.ok(out.text.includes('Under "Organization"') && !out.text.includes("Picked for this message"));
    assert.equal(out.ids, "");
    assert.ok(out.stopped === "time" || warned.some((w) => w.includes("nothing was picked for this turn: it took over 400 ms")), JSON.stringify([out, warned]));
  });

  it("a pick that fails leaves the root alone, and says why", async (t) => {
    const warned: string[] = [];
    t.mock.method(console, "warn", (...a: unknown[]) => void warned.push(a.join(" ")));
    played = decisions({ relevant: ALL, status: 400 });
    const out = await run();
    assert.ok(out.text.includes('Under "Organization"') && !out.text.includes("Picked for this message"));
    assert.deepEqual([out.ids, out.kept], ["", undefined]);
    assert.ok(warned.some((w) => w.includes("[context/memory] nothing was picked for this turn:")), warned.join("\n"));
    assert.deepEqual(openedBy(out), [["Organization", true]]);
  });

  it("is off with no decision model in reach, with `picked` false, and with nothing to pick for: the root alone, no model asked", async () => {
    played = decisions({ relevant: ALL });
    const keyless = ctxOf(services({ secrets: { get: async (k: string) => (k === "ANTHROPIC_API_KEY" ? "a" : undefined) } }));
    const alone = await run({}, keyless);
    assert.ok(alone.text.includes('Under "Organization"'));
    assert.deepEqual(Object.keys(alone).sort(), ["carry", "hash", "ids", "text"], "a language model never stands in unasked");
    for (const cfg of [{ picked: false }, { message: "" }, { message: undefined }]) assert.deepEqual(await run(cfg), alone, JSON.stringify(cfg));
    assert.deepEqual(await run({ name: "" }), { text: "", hash: "", ids: "" }, "a host with no root keeps no memory: nothing is picked either");
    assert.equal(played.asked.length, 0);
  });

  it("a named model turns it on where none is in reach by itself", async (t) => {
    const warned: string[] = [];
    t.mock.method(console, "warn", (...a: unknown[]) => void warned.push(a.join(" ")));
    played = decisions({ relevant: ALL });
    // Named, it is resolved: with no key for it, that is the failure logged.
    const out = await run({ model: "jev" }, ctxOf(services({ secrets: { get: async () => undefined } })));
    assert.ok(out.text.includes('Under "Organization"'));
    assert.ok(warned.some((w) => /nothing was picked for this turn: model "jev" needs TYPESAFE/.test(w)), warned.join("\n"));
  });

  it("an app's sentence about its use is on its line where the app has one, and nothing stands in for it where it has none", async () => {
    // The attribute is not on this graph's schema: it is put on what the reader returns.
    const used = (n: any) => (n?.node_type === "StrutApp" ? { ...n, properties: { ...n.properties, [PICKED.use]: "Used by 4 people on 6 of the last 7 days" } } : n);
    const reader = new Proxy(b.reader, {
      get: (r: any, k) => (k === "search" ? async (p: unknown) => { const out = await r.search(p); return { ...out, nodes: out.nodes.map(used) }; } : typeof r[k] === "function" ? r[k].bind(r) : r[k]),
    });
    const graph = new Proxy(b, { get: (g: any, k) => (k === "reader" ? reader : typeof g[k] === "function" ? g[k].bind(g) : g[k]) });
    const lineIn = async (s: unknown, extra: Record<string, unknown> = {}) => {
      played?.restore();
      played = decisions({ relevant: ALL });
      return (await run({}, ctxOf(s, extra))).text.split("\n").find((l) => l.startsWith('- app "Checkout desk"'))!;
    };
    assert.ok((await lineIn(services({ graph }))).includes("Where orders are paid. Used by 4 people on 6 of the last 7 days. (Ada Park's"));
    assert.ok((await lineIn(services())).includes("Where orders are paid. (Ada Park's"));
    // The sentence is of today: a past job's case has the app without it.
    const trial = { case: "c", claims: [] };
    assert.ok((await lineIn(services({ graph }), { trial: { ...trial, cut: "2026-12-01T00:00:00Z" } })).includes("Where orders are paid. (Ada Park's"));
    assert.ok((await lineIn(services({ graph }), { trial })).includes("Used by 4 people"));
  });

  it("someone strut does not know is no one in the goal, and still gets a pick", async () => {
    played = decisions({ relevant: ALL });
    const out = await run({}, ctxOf(services(), { actor: "ben-c2" }));
    assert.ok(!("asked_by" in played.asked[0]!.state));
    assert.ok(out.text.includes("Checkout desk"));
  });

  it("never offers logs of runs or what judges the work", async () => {
    await b.edges.write({ edge: "LAUNCHED", source_ref_id: refs["ada"]!, target_ref_id: refs["run"]! });
    played = decisions({ relevant: ALL, next: ["Ada Park"] });
    await run();
    const offered = played.asked.flatMap((a) => a.state.candidates.map((c: any) => c.type));
    assert.ok(offered.includes("StrutJob"), offered.join(", "));
    assert.ok(!offered.includes("StrutRun"));
  });
});
