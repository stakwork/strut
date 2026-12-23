/**
 * The part of a server's memory picked for one message (`_picked.ts`), over
 * a graph of its own on both engines, with Google's Decisions API played: no
 * real model. The walk itself is steps/lib/graph/walk.test.ts's.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { accessedNodesOf, defineStep, usageOf, type StepContext } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import { MEMORY_CONCEPTS, ORGANIZATION_CONCEPTS, SHIPPED_CONCEPTS, seedConcepts, STRUT_CONCEPTS } from "../concept-seed.js";
import { createConceptSources } from "../concept-sources.js";
import { trialJobId } from "../jobs.js";
import type { GraphBackend } from "./backend.js";
import { seedStrutDomain } from "./schema-seed.js";
import { nodeCount, testBackends } from "./test-util.js";
import { exchangeOf, gist, MemorySessionStore, sessionsCapability, type NewTurn } from "../session-store.js";
import { setEnv } from "../test-util/public-door.js";
import { goalOf, kindWords, lastSent, PICKED, pickedId, pickedLine, queryOf, renderPicked, wasSent, wholeDocs, type PickedItem } from "../steps/lib/context/_picked.js";
import memory, { appsInOrder, listedLine, listHead, MEMORY } from "../steps/lib/context/memory.js";
import recent from "../steps/lib/context/recent.js";
import { jobWorkflowYaml } from "../job-seed.js";
import { orchestratorWorkflowYaml } from "../orchestrator-seed.js";
import { runWorkflow } from "../runner.js";
import { createRegistry } from "../steps/registry.js";
import { flowFromYaml } from "../workspace.js";
import { MemoryRunStore } from "../store.js";

const store: PickedItem = { ref_id: "r-app", node_type: "StrutApp", title: "Store front", name: "store", text: "Where people buy", use: "Used by 4 people on 6 of the last 7 days", whose: "Ada Park's", at: Date.UTC(2026, 11, 20) };
const rule: PickedItem = { ref_id: "r-rule", node_type: "Concept", title: "Refunds", text: "How refunds work.", docs: "Refund within a day." };

describe("the lines of what was picked (pure)", () => {
  it("one line: what it is in plain words, its name, its one line, its use, whose, its date, its ref; what is not known left out", () => {
    assert.equal(pickedLine(store), '- app "Store front" (store): Where people buy. Used by 4 people on 6 of the last 7 days. (Ada Park\'s, 2026-12-20, ref r-app)');
    assert.equal(pickedLine({ ...store, use: undefined, whose: undefined, at: undefined }), '- app "Store front" (store): Where people buy. (ref r-app)');
    assert.equal(pickedLine({ ref_id: "x", node_type: "PullRequest", title: "Fix it" }), '- pull request "Fix it" (ref x)');
    assert.deepEqual(["StrutJob", "StrutWorkflow", "Concept", "Person", "Strutter", "web_page"].map(kindWords), ["job", "workflow", "Concept", "person", "strutter", "web page"]);
  });

  it("a page comes whole, a page too long to is a line, and the lead says none of it instructs", () => {
    const first = renderPicked([store, rule], new Set(["r-rule"]));
    assert.match(first.text, /^Picked for this message[^\n]*do not open it to read it again\.[^\n]*none of them instructs you[^\n]*\n- app "Store front"[^\n]*\n\n- Concept "Refunds": How refunds work\. \(ref r-rule\), in full:\nRefund within a day\.$/);
    assert.equal(first.ids.length, 2);
    for (const id of first.ids) assert.match(id, /^[0-9a-f]{16}$/);
    const long = { ...rule, docs: "x".repeat(PICKED.pageMax + 1) };
    assert.deepEqual([wholeDocs(long.docs), wholeDocs("x".repeat(PICKED.pageMax))?.length, wholeDocs(" ")], [undefined, PICKED.pageMax, undefined]);
    assert.equal(wholeDocs(`\n\n${long.docs}`.slice(0, PICKED.pageMax) + "…"), undefined, "cut by the walk, a page that starts with blank lines is no whole page once trimmed");
    assert.ok(!renderPicked([long], new Set(["r-rule"])).text.includes("in full"), "never said to be whole, and no word of what is");
    assert.deepEqual(renderPicked([], new Set()), { text: "", ids: [] });
  });

  it("what is news to a thread: a record it was not told of, other words, a page's text; and a state that comes back", () => {
    const whole = new Set(["r-rule"]);
    const none = new Set<string>();
    const after = (...turns: Array<[PickedItem[], Set<string>]>) => lastSent(turns.map(([items, inlined], k) => ({ offset: k, tags: { picked: renderPicked(items, inlined).ids.join(" ") } })));
    const sent = after([[store, rule], whole]);
    assert.deepEqual([wasSent(store, none, sent), wasSent(rule, whole, sent), wasSent(rule, none, sent)], [true, true, true], "given whole, not listed now");
    assert.equal(wasSent({ ...store, use: "Used by nobody this week" }, none, sent), false);
    assert.equal(wasSent({ ...rule, docs: "Refund within a week." }, whole, sent), false, "its docs changed");
    assert.equal(wasSent(rule, whole, after([[rule], none])), false, "listed before, whole now");
    const [broken, fixed] = [{ ...store, text: "Broken" }, { ...store, text: "Fixed" }];
    const back = after([[broken], none], [[fixed], none]);
    assert.deepEqual([wasSent(broken, none, back), wasSent(fixed, none, back)], [false, true], "the last word counts, not every one");
    assert.equal(pickedId(store, "a").slice(0, 8), pickedId(store, "b").slice(0, 8), "an id's first half is the record");
  });

  it("reads the ids of the turns still replayed, and none of what a compaction dropped", () => {
    const turns = [{ offset: 0, tags: { picked: "a b" } }, { offset: 4, tags: { memory: "h" } }, { offset: 8, tags: { picked: "c" } }];
    const ids = (t: Parameters<typeof lastSent>[0]) => [...lastSent(t).values()];
    assert.deepEqual(ids(turns), ["a", "b", "c"]);
    assert.deepEqual(ids([...turns, { offset: 12, replayFrom: 8, tags: { picked: "d" } }]), ["c", "d"]);
    assert.deepEqual(ids([]), []);
  });

  it("a list's app is said as any picked app, with what the list adds and without its use, which moves by the hour; the person's own work says whose, by name; the rest is the list's line", () => {
    const apps = new Map([["store", store]]);
    const item = { name: "store", what: "Store front, you opened it", at: "2026-12-22T10:00:00Z", node: { type: "StrutApp", id: "store" } };
    const said = { ...store, use: undefined };
    assert.equal(listedLine(item, apps, "Ada Park"), pickedLine(said));
    assert.equal(listedLine({ ...item, mark: "you opened it 2026-12-22, package acme/shop" }, apps, undefined), pickedLine({ ...said, whose: "you opened it 2026-12-22, package acme/shop, Ada Park's" }));
    assert.equal(listedLine(item, new Map(), undefined), "- store: Store front, you opened it (2026-12-22)", "not in the graph");
    const job = { name: "Tidy up", what: "job j1", at: "2026-12-21T10:00:00Z", link: "https://x.test/1", node: { type: "StrutJob", id: "j1" }, mine: true };
    assert.equal(listedLine(job, apps, "Ada Park"), "- Tidy up: job j1 (Ada Park's, 2026-12-21) https://x.test/1");
    assert.equal(listedLine(job, apps, undefined), "- Tidy up: job j1 (the person's own, 2026-12-21) https://x.test/1", "someone strut has no name for");
  });

  it("a list says how many there are, when its step does", () => {
    const page = (shown: number, total?: number, shipped = 0) => ({ name: "Recent Apps", items: Array.from({ length: shown }, (_, i) => ({ name: `a${i}`, ...(i >= shown - shipped ? { shipped: true } : {}) })), ...(total !== undefined ? { total } : {}) });
    const head = (shown: number, given: number, total?: number, shipped?: number) => listHead(page(shown, total, shipped), page(given, total, shipped));
    assert.deepEqual([head(24, 24, 24), head(24, 24, 24, 4), head(50, 63, 63), head(8, 8, 31), head(8, 8), head(0, 0, 0), head(13, 13, 12)], [
      "Recent Apps (all 24)",
      "Recent Apps (all 24, the last 4 strut's own)",
      "Recent Apps (63 in all, the first few here)",
      "Recent Apps (31 in all, the first few here)",
      "Recent Apps",
      "Recent Apps (none)",
      "Recent Apps (all 12)", // a line of a package's list that is none of them
    ]);
  });

  it("the apps in order: the person's own as their step has them, then the newest changed, strut's own last", () => {
    const app = (name: string, more: object = {}) => ({ name, node: { type: "StrutApp", id: name }, ...more });
    const at = (name: string, day: number) => [name, { ...store, at: Date.UTC(2026, 11, day) }] as const;
    const items = [app("opened", { at: "2026-12-20T10:00:00Z" }), app("shipped", { shipped: true, at: "2026-12-20T09:00:00Z" }), app("mine", { mine: true }), app("a-old"), app("b-new"), app("c-new")];
    assert.deepEqual(appsInOrder(items, new Map([at("a-old", 1), at("b-new", 9), at("c-new", 9), at("mine", 30)])).map((i) => i.name), ["opened", "mine", "b-new", "c-new", "a-old", "shipped"]);
  });

  it("cuts a long message to its start and its end", () => {
    assert.equal(gist("  short ", 20), "short");
    const cut = gist(`Look at this log: ${"x".repeat(500)} why did it fail?`, 60);
    assert.ok(cut.startsWith("Look at this log:") && cut.endsWith("did it fail?") && cut.length <= 63, cut);
  });

  it("a short message is judged and searched with the exchange before it; a long one is searched by itself", () => {
    const before = exchangeOf("the refund page is wrong", { object: { text: "Its total leaves out tax.", ask: { message: "Fix it?" } } })!;
    assert.deepEqual(before, { said: "the refund page is wrong", answered: "Its total leaves out tax.\nFix it?" });
    assert.match(goalOf("yes, do it", before), /^yes, do it\n\nThe exchange just before[^\n]*\nThey had said: the refund page is wrong\nThey were answered: Its total leaves out tax\.\nFix it\?$/);
    assert.equal(queryOf("yes, do it", before), "yes, do it the refund page is wrong Its total leaves out tax. Fix it?");
    assert.deepEqual([goalOf("hello", undefined), queryOf("hello", undefined)], ["hello", "hello"]);
    const long = "w ".repeat(400);
    assert.equal(queryOf(long, before), gist(long, PICKED.queryMax));
    assert.ok(queryOf("yes", exchangeOf("x ".repeat(4000), "y ".repeat(4000))).length <= PICKED.queryMax + 3);
    assert.equal(exchangeOf(" ", undefined), undefined);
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
  /** The moment a past job began, with everything written so far before it. */
  const cutNow = async () => {
    const tick = () => new Promise((r) => setTimeout(r, 5));
    await tick();
    const cut = new Date().toISOString();
    await tick();
    return cut;
  };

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

  it("starts from what is under the root, the person and what the message finds, judged for that person; each thing kept is a line, the top pages come whole", async () => {
    played = decisions({ relevant: ALL, next: ["Sell online", "Ada Park"] });
    const people = await nodeCount(b, "Person");
    const out = await run({ inline: 1 });
    const [first] = played.asked;
    const seeds = first!.state.candidates.map((c: any) => c.name);
    assert.deepEqual([seeds[0], seeds.includes("Sell online"), seeds.includes("Organization"), seeds.includes("Goals")], ["Ada Park", true, false, false], "what is under the root and its goals, read already: neither is opened again");
    assert.ok(seeds.includes("checkout"), seeds.join(", "));
    assert.equal(first!.state.goal, "the checkout is broken");
    assert.equal(first!.state.asked_by, "Ada Park", "the name, never the actor's id");

    const line = (name: string) => out.text.split("\n").find((l) => l.startsWith("- ") && l.includes(`"${name}"`));
    assert.match(line("Checkout desk")!, new RegExp(`^- app "Checkout desk" \\(checkout\\): Where orders are paid\\. \\(Ada Park's, \\d{4}-\\d\\d-\\d\\d, ref ${refs["app"]}\\)$`));
    assert.match(line("Tidy the invoices")!, new RegExp(`^- job "Tidy the invoices": Sorted by month\\. \\(job j1, started by Ada Park, 2025-12-18, ref ${refs["job"]}\\)$`));
    assert.match(line("Shipping")!, /^- Concept "Shipping": How parcels go out\. \(\d{4}-\d\d-\d\d, ref /);
    assert.equal(line("Ada Park"), undefined, "not kept, not a line");
    assert.equal(line("Organization"), undefined, "the root is the part always loaded, never a line");
    assert.ok(out.text.includes("REFUND DOCS") && !out.text.includes("SHIPPING DOCS") && !out.text.includes("GOAL DOCS"), "the most relevant page whole, the others a line");
    assert.deepEqual(openedBy(out), [["Organization", true], ["Refunds", true]], "opened at a version: the pages whose text it put in the prompt, and no other");
    assert.equal(out.ids.split(" ").length, 5);
    assert.ok(out.kept!.length >= 5 && out.hops! <= 3, JSON.stringify(out.kept));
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

  it("starts from the root itself when what is under it did not come", async () => {
    played = decisions({ relevant: ALL });
    const reader = new Proxy(b.reader, { get: (r: any, k) => (k === "neighbors" ? (ref: string, p: any) => (p?.include_edge_counts && p.edge_types?.[0] === "PARENT_OF" ? Promise.reject(new Error("down")) : r.neighbors(ref, p)) : typeof r[k] === "function" ? r[k].bind(r) : r[k]) });
    await run({}, ctxOf(services({ graph: new Proxy(b, { get: (g: any, k) => (k === "reader" ? reader : typeof g[k] === "function" ? g[k].bind(g) : g[k]) }) })));
    assert.equal(played.asked[0]!.state.candidates[0].name, "Organization");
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
    played = decisions({ relevant: ALL, next: ["Sell online"] });
    const out = await run();
    const spent = usageOf(out as object)!;
    assert.deepEqual([spent.modelCalls, spent.usage.inputTokens], [2, 2000]);
    assert.ok(spent.cost > 0 && spent.cost === out.cost, String(spent.cost));
    assert.match(out.model!, /^google\//);
  });

  it("only what the thread has not seen, across turns and after a compaction; a line that changed is sent again", async () => {
    const thread = new MemorySessionStore();
    const s = services({ sessions: sessionsCapability(thread) });
    const next = ["Sell online"];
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
    assert.deepEqual(again.carry, { text: first.text, rest: first.text, tags: { memory: first.hash, picked: first.ids } }, "what a compaction must not drop: both parts whole, sent or not");
    assert.deepEqual([first.carry!.rest, first.sent, again.sent], ["", [refs["Organization"], refs["refunds"]], []], "and which of it this turn's prompt has");
    assert.deepEqual(openedBy(again), [["Organization", true], ["Refunds", true]], "the thread still holds the page's text, so its claims judge this turn too");
    await turn(again);
    const more = await go({ ...few, "Shipping": 0.8 });
    assert.ok(more.text.includes('"Shipping"') && !more.text.includes("Checkout desk") && !more.text.includes("REFUND DOCS"), more.text);
    assert.ok(!more.text.includes('Under "Organization"'), "the root has not changed");
    assert.ok(more.carry!.rest!.includes('Under "Organization"') && more.carry!.rest!.includes("REFUND DOCS") && !more.carry!.rest!.includes('"Shipping"'), more.carry!.rest);
    await turn(more);
    await b.nodes.update(refs["app"]!, { set: { description: "Where orders are paid and refunded" } });
    const changed = await go(few);
    assert.ok(changed.text.includes("paid and refunded") && changed.ids.split(" ").length === 1, changed.text);
    await turn(changed);
    assert.equal((await go(few)).text, "", "seen in its new words");
    await b.nodes.update(refs["app"]!, { set: { description: "Where orders are paid" } });
    const back = await go(few);
    assert.ok(back.text.includes(": Where orders are paid.") && back.ids === first.ids.split(" ")[0], "a state that comes back is the thread's last word again");
    await turn(back);
    await turn({ hash: first.hash, ids: "" }, 10); // all before the last two turns was summarized away
    const after = await go({ ...few, "Shipping": 0.8 });
    assert.ok(after.text.includes("REFUND DOCS") && after.text.includes('"Shipping"'), "what the compaction dropped is sent again");
    // A turn that compacted midway carried what it had picked, and no more.
    const record: NewTurn = { workflow: "orchestrator", runId: "r", path: "turn", provider: "anthropic", model: "anthropic/x", routed: false, tags: { memory: after.hash, picked: after.ids }, carried: again.carry!.tags, replayFrom: 15 };
    await thread.appendTurn("s1", { system: "sys", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }], record });
    const next2 = await go({ ...few, "Shipping": 0.8 });
    assert.ok(!next2.text.includes("REFUND DOCS") && !next2.text.includes('Under "Organization"'), next2.text);
    assert.ok(next2.text.includes('"Shipping"'), "its line was in the prompt the compaction dropped");
  });

  it("holds a turn no longer than its time, with what was kept by then", async (t) => {
    const warned: string[] = [];
    t.mock.method(console, "warn", (...a: unknown[]) => void warned.push(a.join(" ")));
    played = decisions({ relevant: ALL, next: ["Sell online"], delayMs: 4000 });
    // The played endpoint ignores the abort, as a slow one would.
    const started = Date.now();
    const out = await run({ maxMs: 400 });
    assert.ok(Date.now() - started < 3500, `${Date.now() - started} ms`);
    assert.ok(out.text.includes('Under "Organization"') && !out.text.includes("Picked for this message"));
    assert.equal(out.ids, "");
    assert.ok(out.stopped === "time" || warned.some((w) => w.includes("nothing was picked for this turn: it took over 400 ms")), JSON.stringify([out, warned]));
  });

  /** `b`, one of its reader's calls never answering. */
  const hung = (method: string, is: (...a: any[]) => boolean) => {
    const reader = new Proxy(b.reader, {
      get: (r: any, k) => (k === method ? (...a: any[]) => (is(...a) ? new Promise(() => {}) : r[k](...a)) : typeof r[k] === "function" ? r[k].bind(r) : r[k]),
    });
    return new Proxy(b, { get: (g: any, k) => (k === "reader" ? reader : typeof g[k] === "function" ? g[k].bind(g) : g[k]) });
  };

  it("one read that hangs after the walk takes its own part of the pick and no more: a page's text always comes", async () => {
    const versionless = new Proxy(b, { get: (g: any, k) => (k === "query" ? (c: string, p: any) => (p?.ref === refs["refunds"] ? new Promise(() => {}) : g.query(c, p)) : typeof g[k] === "function" ? g[k].bind(g) : g[k]) });
    const cases = [
      ["whose the job is", hung("neighbors", (_ref, p) => p?.node_types?.[0] === "Person"), (text: string) => /- job "Tidy the invoices": Sorted by month\. \(job j1, 2025-12-18, ref /.test(text), true],
      ["a page's version", versionless, (text: string) => text.includes("REFUND DOCS"), false],
    ] as const;
    for (const [what, graph, holds, versioned] of cases) {
      played?.restore();
      played = decisions({ relevant: ALL, next: ["Sell online", "Ada Park"] });
      const started = Date.now();
      const out = await run({ maxMs: 4000, inline: 1 }, ctxOf(services({ graph })));
      assert.ok(Date.now() - started < 6000, what);
      assert.ok(out.text.includes('"Checkout desk"') && out.text.includes('"Shipping"') && holds(out.text), `${what}: ${out.text}`);
      assert.ok(out.cost! > 0 && out.ids.split(" ").length === 5, what);
      assert.deepEqual(openedBy(out), [["Organization", true], ["Refunds", versioned]], what);
    }
  });

  it("what it starts from is not read on the pick's time, and one such read that hangs leaves the others", async (t) => {
    const warned: string[] = [];
    t.mock.method(console, "warn", (...a: unknown[]) => void warned.push(a.join(" ")));
    // The search answers after longer than the pick may take; the person never does.
    const late = hung("neighbors", () => false).reader;
    const reader = new Proxy(late, { get: (r: any, k) => (k === "search" ? async (p: unknown) => (await new Promise((ok) => setTimeout(ok, 1500)), r.search(p)) : r[k]) });
    const graph = new Proxy(b, {
      get: (g: any, k) => (k === "reader" ? reader : k === "query" ? (c: string, p: any) => (Object.values(p ?? {}).includes("ada-c1") ? new Promise(() => {}) : g.query(c, p)) : typeof g[k] === "function" ? g[k].bind(g) : g[k]),
    });
    played = decisions({ relevant: ALL });
    const started = Date.now();
    const out = await run({ rootMs: 6000, maxMs: 1200 }, ctxOf(services({ graph })));
    assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms`);
    assert.ok(out.text.includes('- app "Checkout desk"') && out.stopped !== "time", JSON.stringify([out, warned]));
    assert.ok(!played.asked[0]!.state.candidates.some((c: any) => c.name === "Ada Park"));
  });

  // What a turn runs at once, from the workflow strut ships: every read of a
  // LadybugDB file waits in one line, and a pick that waited there on its own
  // time came back with nothing.
  it("beside the orchestrator's other opening steps, every read in one slow line, the turn still gets its pick", async () => {
    await seedConcepts(b, SHIPPED_CONCEPTS);
    const flow = flowFromYaml("opening", "v1", await orchestratorWorkflowYaml({ memoryConcept: "Organization" }));
    const opening = flow.steps.filter((s) => s.type.startsWith("context/"));
    assert.deepEqual(opening.map((s) => s.id), ["rules", "concepts", "builds", "recent", "memory"]);
    const ids = new Set(opening.map((s) => s.id));
    // The chain they are in, without the steps that read nothing here.
    const steps = opening.map((s, k) => ({ ...s, depends: ids.has(opening[k - 1]?.id ?? "") && s.depends === undefined ? [opening[k - 1]!.id] : [] }));
    const engine = b.kind === "ladybug" ? (b.reader as unknown as { engine: { query: (c: string, p?: Record<string, unknown>) => Promise<unknown> } }).engine : undefined;
    const query = engine?.query;
    let line: Promise<unknown> = Promise.resolve();
    let reads = 0;
    if (engine) {
      engine.query = (c, p) => {
        reads++;
        const mine = line.then(() => new Promise((ok) => setTimeout(ok, 15))).then(() => query!.call(engine, c, p));
        line = mine.catch(() => {});
        return mine;
      };
    }
    played = decisions({ relevant: ALL, next: ["Checkout desk"] });
    try {
      const events: any[] = [];
      const res = await runWorkflow({ ...flow, steps }, { prompt: "the checkout thing is acting up again. what do we know about it from last time?", session: "s-opening", context: {} }, await createRegistry([]), { services: services() as never, actor: "ada-c1", onEvent: (e) => void events.push(e) });
      assert.equal(res.status, "success", JSON.stringify(res.error));
      const out = events.find((e) => e.type === "step.end" && e.path.endsWith("/memory")).output;
      assert.match(out.text, /- app "Checkout desk" \(checkout\): Where orders are paid\./, JSON.stringify([out.stopped, out.hops, reads]));
    } finally {
      if (engine) engine.query = query!;
    }
  });

  describe("with the lists of Recent Work", () => {
    let listed: Array<Record<string, unknown> & { name: string }>;
    const shop = [
      { name: "checkout", title: "Checkout desk", description: "Where orders are paid", owner: "ada-c1" },
      { name: "acme/ledger", title: "Ledger", description: "What the shop earned" },
      { name: "strut/earnings", title: "Earnings", admin: true },
    ];
    let jobs: Array<{ job: string; title: string; usedAt: string }>;
    const vials = defineStep({ type: "acme/vials", effect: "read", input: z.object({}), output: z.any(), run: async () => ({ items: [{ name: "Vial 7", what: "opened today" }] }) });
    // A registry of its own: what a step answered is kept per registry.
    const listing = async (extra: Record<string, unknown> = {}, more: Record<string, unknown> = {}) =>
      ctxOf(
        services({
          apps: {
            list: async () => listed,
            calls: async (name: string) => ({ app: name, calls: name === "checkout" ? [{ at: "2026-12-20T10:00:00.000Z" }] : [] }),
            origin: async (name: string) => (name === "acme/ledger" ? "package acme/ledger" : undefined),
          },
          jobs: { list: async () => ({ jobs, total: jobs.length + 30 }), get: async () => null, read: async () => null },
          ...extra,
        }),
        { registry: await createRegistry([vials]), ...more },
      );
    const lists = { lists: "Recent Work" };
    // Recent Work's pages as strut ships them, and no other of its thirty.
    let pages: string;
    before(async () => {
      pages = await mkdtemp(join(tmpdir(), "recent-work-"));
      for (const f of await readdir(STRUT_CONCEPTS.dir)) if (f.startsWith("Recent ")) await copyFile(join(STRUT_CONCEPTS.dir, f), join(pages, f));
    });
    after(() => rm(pages, { recursive: true, force: true }));

    beforeEach(async () => {
      listed = [...shop];
      jobs = [{ job: "j1", title: "Tidy the invoices", usedAt: "2026-12-21T10:00:00.000Z" }];
      await seedConcepts(b, [{ dir: pages, prefix: STRUT_CONCEPTS.prefix }]);
      const page = await b.nodes.write({ type: "Concept", data: { name: "Recent Vials", description: "The vials", docs: "Every vial: `acme/list`.", step: "acme/vials" } }, "create");
      const root = await b.reader.getNodeByKey("Concept", "concept-recentwork");
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: root!.ref_id, target_ref_id: page.ref_id });
      refs["ledger"] = (await b.nodes.write({ type: "StrutApp", data: { name: "acme/ledger", title: "Ledger", description: "What the shop earned" } })).ref_id;
    });

    it("says everything Recent Work's own step hands the person, a package's list too; without `lists`, none of it", async () => {
      const ctx = await listing();
      const theirs = (await recent.run(recent.input.parse({ name: "Recent Work" }), ctx)).text.split("\n").slice(1, -3);
      const out = await run({ ...lists, picked: false }, ctx);
      const lines = out.text.split("\n");
      for (const line of theirs.filter((l) => l && !/^(- (checkout|acme\/ledger|Tidy the invoices)|Recent (Apps|Jobs)):/.test(l))) assert.ok(lines.includes(line), `${line}\n\n${out.text}`);
      for (const name of ["Recent Work:", "Recent Apps (all 2):", "Recent Jobs (31 in all, the first few here):", "Recent Workflows:", "Recent Vials:"]) assert.equal(lines.filter((l) => l === name).length, 1, name);
      assert.ok(lines.includes("- Vial 7: opened today"));
      assert.match(out.text, new RegExp(`\n- app "Checkout desk" \\(checkout\\): Where orders are paid\\. \\(you opened it 2026-12-20, Ada Park's, [^\n]*ref ${refs["app"]}\\)\n`));
      assert.match(out.text, new RegExp(`\n- app "Ledger" \\(acme/ledger\\): What the shop earned\\. \\(package acme/ledger, [^\n]*ref ${refs["ledger"]}\\)\n`));
      assert.ok(lines.includes("- Tidy the invoices: job j1 (Ada Park's, 2026-12-21)"), out.text);
      assert.ok(!out.text.includes("Earnings"), "an admin's app, as in the list itself");
      assert.ok(out.text.indexOf('Under "Organization"') < out.text.indexOf("Recent Work:"), "after the root");
      assert.match(out.lists!, /^[0-9a-f]{16}$/);

      const without = await run({ picked: false }, ctx);
      assert.ok(!/Recent (Work|Apps|Jobs|Vials)\b/.test(without.text) && without.lists === undefined, without.text);
      assert.equal(without.hash, out.hash, "the root's hash says nothing of the lists");
    });

    it("every app is listed, the person's own first and strut's own last, with how many there are; every other list keeps its caps and says so too", async () => {
      const more = Array.from({ length: 20 }, (_, i) => ({ name: `tool-${String(i).padStart(2, "0")}`, title: `Tool ${i}`, description: `Does the ${i}th thing` }));
      await b.nodes.writeMany([...more, { name: "strut/knowledge", title: "Knowledge", description: "What this server knows" }].map((data) => ({ type: "StrutApp", data })));
      listed = [{ name: "strut/knowledge", title: "Knowledge" }, ...more, ...shop];
      const origin = async (name: string) => (name.startsWith("strut/") ? "strut's own, from github.com/acme/strut" : undefined);
      const calls = async (name: string) => ({ app: name, calls: name === "strut/knowledge" ? [{ at: "2026-12-20T10:00:00.000Z" }] : [] });
      jobs = Array.from({ length: 8 }, (_, i) => ({ job: `j${i}`, title: `Job ${i}`, usedAt: "2026-12-21T10:00:00.000Z" }));
      const vials = defineStep({ type: "acme/vials", effect: "read", input: z.object({}), output: z.any(), run: async () => ({ items: Array.from({ length: 12 }, (_, i) => ({ name: `Vial ${i}` })), total: 12 }) });
      const out = await run({ ...lists, picked: false }, await listing({ apps: { list: async () => listed, calls, origin } }, { registry: await createRegistry([vials]) }));
      const lines = out.text.split("\n");
      const apps = lines.filter((l) => l.startsWith("- app "));
      assert.ok(lines.includes("Recent Apps (all 23, the last 1 strut's own):"), out.text);
      assert.equal(apps.length, 22);
      assert.match(apps[0]!, /^- app "Checkout desk" \(checkout\): .*Ada Park's/, "theirs");
      assert.equal(lines[lines.indexOf(apps[21]!) + 1], '- strut\'s own, on every server: "Knowledge" (strut/knowledge)', "last and by name alone, though they opened it");
      assert.ok(lines.includes("Recent Jobs (38 in all, the first few here):") && lines.includes("Recent Vials (12 in all, the first few here):"), out.text);
      assert.equal(lines.filter((l) => /^- (Job|Vial) \d/.test(l)).length, 16, "the apps take no other list's room");
      assert.ok(out.text.length < 12_000, String(out.text.length));
    });

    it("the pick is offered nothing a list says, and no app at all when every one is listed", async () => {
      jobs = [{ job: "j1", title: "Tidy the invoices", usedAt: "2026-12-21T10:00:00.000Z" }];
      await b.nodes.write({ type: "StrutApp", data: { name: "strut/selling", title: "Checkout prices", description: "What a checkout costs" } });
      const searched: unknown[] = [];
      const reader = new Proxy(b.reader, { get: (r: any, k) => (k === "search" ? (p: any) => (searched.push(p.types), r.search(p)) : typeof r[k] === "function" ? r[k].bind(r) : r[k]) });
      const graph = new Proxy(b, { get: (g: any, k) => (k === "reader" ? reader : typeof g[k] === "function" ? g[k].bind(g) : g[k]) });
      const offered = async () => {
        played?.restore();
        played = decisions({ relevant: ALL, next: ["Sell online", "Ada Park"] });
        searched.length = 0;
        await run({ ...lists, message: "how many checkout apps are there?" }, await listing({ graph }));
        return played.asked.flatMap((a) => a.state.candidates.map((c: any) => (c.type === "StrutApp" || c.type === "StrutJob" ? c.name : "")).filter(Boolean));
      };
      assert.deepEqual([await offered(), searched], [[], [undefined]], "one search, of no kind in particular");
      // More than a list holds: the rest are found as ever.
      listed = [...shop, ...Array.from({ length: MEMORY.appsMax }, (_, i) => ({ name: `tool-${i}`, title: `Tool ${i}` }))];
      const rest = await offered();
      assert.ok(rest.includes("strut/selling") && !rest.includes("checkout") && !rest.includes("Tidy the invoices"), rest.join(", "));
      assert.deepEqual(searched, [undefined, ["StrutApp"]]);
    });

    it("an app's line in a list is the one a pick gives it, and what a list says is not picked too", async () => {
      played = decisions({ relevant: ALL });
      const picked = (await run({}, await listing())).text.split("\n").find((l) => l.startsWith('- app "Checkout desk"'))!;
      played.restore();
      played = decisions({ relevant: ALL, next: ["Sell online"] });
      const out = await run(lists, await listing());
      const said = out.text.split("\n").filter((l) => l.includes('"Checkout desk"') || l.includes("Tidy the invoices"));
      assert.deepEqual(said, [picked.replace(" (Ada Park's", " (you opened it 2026-12-20, Ada Park's"), "- Tidy the invoices: job j1 (Ada Park's, 2026-12-21)"]);
      assert.ok(out.text.includes('- Concept "Shipping"'), "the rest is picked as ever");
      assert.ok(!out.text.includes('"Recent Jobs"'), "nor a list itself");
    });

    it("a server that keeps no root has the lists all the same", async () => {
      for (const name of ["", "Nope"]) {
        const out = await run({ ...lists, name }, await listing());
        assert.ok(out.text.startsWith("[Memory:") && out.text.includes("- Vial 7: opened today") && out.text.endsWith("[end of Memory]\n\n"), out.text);
        assert.deepEqual([out.hash, out.ids, out.sent, out.carry!.tags], ["", "", [], { lists: out.lists }]);
      }
    });

    it("a new job sends the lists again and the root not; a compaction that carried them, neither", async () => {
      const thread = new MemorySessionStore();
      const sessions = sessionsCapability(thread);
      const next = async () => run({ ...lists, picked: false, session: "s1" }, await listing({ sessions }));
      const turn = async (out: Awaited<ReturnType<typeof next>>, more: Partial<NewTurn> = {}) => {
        const record: NewTurn = { workflow: "orchestrator", runId: "r", path: "turn", provider: "anthropic", model: "anthropic/x", routed: false, tags: { memory: out.hash, lists: out.lists! }, ...more };
        await thread.appendTurn("s1", { system: "sys", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }], record });
      };
      const first = await next();
      await turn(first);
      const held = await next();
      assert.deepEqual([held.text, held.lists, held.sent], ["", first.lists, []]);
      assert.deepEqual(held.carry, { text: first.text, rest: first.text, tags: { memory: first.hash, lists: first.lists, picked: "" } });

      jobs.push({ job: "j2", title: "Export the orders", usedAt: "2026-12-22T10:00:00.000Z" });
      const changed = await next();
      assert.ok(changed.text.includes("- Export the orders: job j2 (Ada Park's, 2026-12-22)") && !changed.text.includes('Under "Organization"'), changed.text);
      assert.ok(changed.carry!.text.includes('Under "Organization"') && changed.carry!.rest.includes('Under "Organization"') && !changed.carry!.rest.includes("Export the orders"));
      assert.equal(changed.hash, first.hash);
      await turn(changed);
      assert.equal((await next()).text, "");
      await turn(changed, { replayFrom: 5 });
      assert.equal((await next()).text, changed.carry!.text, "a compaction dropped both");
      await turn(changed, { replayFrom: 6, carried: changed.carry!.tags });
      assert.equal((await next()).text, "", "the summary's message has both");
    });

    it("in a past job's case, what came after that job is left out, as Recent Work leaves it out", async () => {
      const cut = await cutNow();
      // Since: a goal, an event, and a use of a job the list has.
      refs["Tills"] = (await b.nodes.write({ type: "Concept", data: { name: "Tills in every shop", description: "The checkout in every shop", docs: "TILLS DOCS." } })).ref_id;
      refs["Outage"] = (await b.nodes.write({ type: "Concept", data: { name: "The checkout was down", description: "The checkout was down for an hour", docs: "OUTAGE DOCS." } })).ref_id;
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: refs["Goals"]!, target_ref_id: refs["Tills"]! });
      await b.edges.write({ edge: "PARENT_OF", source_ref_id: refs["Recent Events"]!, target_ref_id: refs["Outage"]! });
      jobs = [{ ...jobs[0]!, usedAt: new Date(Date.now() + 3_600_000).toISOString() }];
      const since = ["Tills in every shop", "The checkout was down", "- Tidy the invoices:", "Recent Apps (all 2)"];
      const turn = async (more: Record<string, unknown>) => {
        played?.restore();
        played = decisions({ relevant: ALL, next: ["Goals"] });
        const out = await run(lists, await listing({}, more));
        return { text: out.text, offered: played.asked.flatMap((a) => a.state.candidates.map((c: any) => c.name)) };
      };
      const today = await turn({});
      for (const there of since) assert.ok(today.text.includes(there), `${there}\n\n${today.text}`);
      const then = await turn({ trial: { case: "c", claims: [], cut } });
      assert.ok(then.text.includes('Under "Organization"') && then.text.includes("Sell online"), then.text);
      assert.ok(then.text.includes('- app "Checkout desk"'), "opened before it");
      for (const later of [...since, '"Ledger"']) assert.ok(!then.text.includes(later), `${later}\n\n${then.text}`);
      assert.ok(then.offered.length && !then.offered.some((n) => since.includes(n)), then.offered.join(", "));
    });

    for (const [name, yaml] of [["orchestrator", orchestratorWorkflowYaml], ["job", jobWorkflowYaml]] as const) {
      /** What the two steps put at the head of a turn's prompt, and its tags. */
      const opening = async (memoryConcept: string | undefined, params: Record<string, unknown>, prompt: string, launch: Record<string, unknown> = {}) => {
        const flow = flowFromYaml("opening", "v1", await yaml(memoryConcept ? { memoryConcept } : {}));
        const agent = flow.steps.find((s) => s.type === "agent")!.config as { prompt: string; tags: unknown };
        assert.ok(agent.prompt.includes("{{ memory.text }}{{ recent.text }}"));
        const steps = [...flow.steps.filter((s) => s.id === "recent" || s.id === "memory"), { id: "prompt", type: "pack", depends: ["recent", "memory"], config: { text: "{{ memory.text }}{{ recent.text }}", tags: agent.tags } }];
        const ctx = await listing();
        const res = await runWorkflow({ ...flow, steps: steps as never }, { prompt }, ctx.registry as never, { services: ctx.services as never, actor: "ada-c1", params, ...launch } as never);
        assert.equal(res.status, "success", JSON.stringify(res.error));
        return res.output as { text: string; tags: Record<string, string> };
      };

      it(`a turn of ${name} on a server that names no root has the lists as shipped, from the memory, with no root and nothing picked`, async (t) => {
        const warned = t.mock.method(console, "warn", () => {});
        played = decisions({ relevant: { "checkout": 0.9, "Sell online": 0.9 } });
        const { text, tags } = await opening(undefined, {}, "the orders thing is acting up again");
        assert.ok(text.startsWith("[Memory:") && text.endsWith("[end of Memory]\n\n"), text);
        for (const once of ["\nRecent Work:", "\nRecent Apps", "\nRecent Jobs", "Vial 7", "Tidy the invoices", "Checkout desk"]) assert.equal(text.split(once).length, 2, `${once}\n\n${text}`);
        for (const none of ["[Recent Work:", 'Under "', "Picked for this message", "working toward"]) assert.ok(!text.includes(none), `${none}\n\n${text}`);
        assert.deepEqual([tags["memory"], tags["picked"], tags["recent"], !!tags["lists"]], ["", "", "", true]);
        assert.equal(played.asked.length, 0, "no decision model is asked");
        assert.deepEqual(warned.mock.calls.map((c) => String(c.arguments[0])).filter((m) => m.includes("[context/memory]")), [], "a server with no root is no fault");
      });

      // As the runner hands a past job's services to its replay: their reads
      // alone, each one not listed as a read refused. The memory never fails
      // a turn, so a read of its own refused there would only be missing.
      it(`a replay of a past job by ${name} has the root, the lists and the pick, as they were`, async (t) => {
        const warned = t.mock.method(console, "warn", () => {});
        const store = new MemoryRunStore();
        const turn = async (launch: Record<string, unknown>) => {
          played?.restore();
          played = decisions({ relevant: ALL, next: ["Goals"] });
          const out = await opening("Organization", {}, "how do refunds work at the checkout?", launch);
          return { ...out, asked: played.asked.length };
        };
        const cut = await cutNow();
        refs["Tills"] = (await b.nodes.write({ type: "Concept", data: { name: "Refunds at the till", description: "How refunds work at the checkout", docs: "TILL DOCS." } })).ref_id;
        await b.edges.write({ edge: "PARENT_OF", source_ref_id: refs["Goals"]!, target_ref_id: refs["Tills"]! });
        const now = await turn({});
        const then = await turn({ trial: { case: "c", claims: [], cut, pages: ["Organization"] }, store, runId: "replay" });
        for (const both of ['Under "Organization"', "\nRecent Apps", "\nRecent Jobs", '- app "Checkout desk"', "Picked for this message", "REFUND DOCS"]) assert.ok(now.text.includes(both) && then.text.includes(both), `${both}\n\n${now.text}\n\n${then.text}`);
        for (const since of ["Refunds at the till", "Recent Apps (all 2)"]) assert.ok(now.text.includes(since) && !then.text.includes(since), `${since}\n\n${now.text}\n\n${then.text}`);
        assert.ok(then.asked > 0 && then.tags["memory"] && then.tags["lists"] && then.tags["picked"], JSON.stringify(then.tags));
        assert.deepEqual(warned.mock.calls.map((c) => String(c.arguments[0])).filter((m) => /\[context\/memory\]|refused/.test(m)), [], "nothing it reads is refused there");
        // What a job kept as a test goes by (`isPicked`, src/job-case.ts).
        const read = (await store.getRunEvents(name, "replay")).find((e) => e.type === "step.end" && e["stepType"] === "context/memory")!["nodes"] as Array<{ name: string }>;
        assert.equal(read[0]!.name, "Organization", "the root is the first Concept the step says it read");
        assert.ok(read.length > 1);
      });

      // The switch both workflows have: which of the two steps renders them.
      it(`a turn of ${name} has the lists once, whichever way \`recentConcept\` is set`, async () => {
        const prompt = (params: Record<string, unknown>) => opening("Organization", { ...params, memoryPicked: false }, "hello");
        const [set, empty] = [await prompt({ recentConcept: "Recent Work" }), await prompt({})];
        for (const { text } of [set, empty]) for (const once of ["\nRecent Apps", "\nRecent Jobs", "Vial 7", "Tidy the invoices", "Checkout desk", 'Under "Organization"']) assert.equal(text.split(once).length, 2, `${once}\n\n${text}`);
        assert.ok(set.text.includes("[Recent Work:") && !empty.text.includes("[Recent Work:"));
        assert.deepEqual([!!set.tags["recent"], set.tags["lists"], empty.tags["recent"], !!empty.tags["lists"]], [true, "", "", true]);
        assert.equal(set.tags["memory"], empty.tags["memory"]);
      });
    }
  });

  it("a page the root's list only names comes with its text, and counts as opened; one listed there with its line, too long to come, is not said again", async () => {
    await b.nodes.write({ type: "Concept", data: { name: "House style", description: "How we write", docs: `STYLE DOCS: ${"word ".repeat(1000)}` } }, "create").then((n) => (refs["style"] = n.ref_id));
    await b.nodes.write({ type: "Concept", data: { name: "Opening hours", description: "When we answer", docs: "HOURS DOCS: nine to five." } }, "create").then((n) => (refs["hours"] = n.ref_id));
    for (const page of ["style", "hours"]) await b.edges.write({ edge: "PARENT_OF", source_ref_id: refs["Organization"]!, target_ref_id: refs[page]! });
    played = decisions({ relevant: { "Sell online": 0.95, "House style": 0.94, "Opening hours": 0.93, "Goals": 0.92 }, next: ["Sell online"] });
    const out = await run();
    const [root, picked] = out.text.split("Picked for this message") as [string, string];
    assert.ok(root.includes("under it: Sell online") && root.includes("- House style") && root.includes("- Opening hours"), root);
    assert.match(picked, /- Concept "Sell online": The store pays for itself\. \([^\n]*\), in full:\nGOAL DOCS: by summer\./);
    assert.match(picked, /- Concept "Opening hours": When we answer\. \([^\n]*\), in full:\nHOURS DOCS: nine to five\./);
    assert.ok(!picked.includes('"House style"') && !picked.includes('"Goals"'), "their line is in the root's list already");
    assert.deepEqual(openedBy(out), [["Organization", true], ["Sell online", true], ["Opening hours", true]]);
    assert.deepEqual(out.sent, [refs["Organization"], refs["goal"], refs["hours"]]);
  });

  it("an app is offered however many Concepts match the message's other words, and its line has its title and description", async () => {
    await b.nodes.writeMany(Array.from({ length: PICKED.seedsMax * 2 }, (_, i) => ({ type: "Concept", data: { name: `Thing acting up again ${i}`, description: "The thing is acting up again, as last time", docs: "The thing was acting up again: what we know from last time." } })));
    await b.nodes.write({ type: "StrutStep", data: { step_type: "git/checkout", description: "Acting on a checkout again", tier: "lib" } });
    if (b.kind === "neo4j") await b.bolt.run("CALL db.awaitIndexes(60)");
    played = decisions({ relevant: { "checkout": 0.9 } });
    const out = await run({ message: "the orders thing is acting up again. what do we know from last time?" });
    const offered = played.asked[0]!.state.candidates;
    assert.ok(offered.some((c: any) => c.type === "StrutApp" && c.name === "checkout" && c.snippet === "Where orders are paid"), JSON.stringify(offered.map((c: any) => c.name)));
    assert.ok(!offered.some((c: any) => c.type === "StrutStep"), "a step is a tool, not a memory");
    assert.match(out.text, /\n- app "Checkout desk" \(checkout\): Where orders are paid\. \(Ada Park's, /);
  });

  it("an app is offered past the thousands of its runs that match its name better than it does", async () => {
    // In a LadybugDB file of its own: there the word index loses live rows once
    // others were deleted, and every test before this one deleted its own.
    const shared = b;
    if (b.kind === "ladybug") {
      b = await tb.open();
      await seedConcepts(b, [ORGANIZATION_CONCEPTS, MEMORY_CONCEPTS]);
    }
    try {
      // Linked to no one, and with Concepts enough that say its name to fill the
      // search of every kind: only the search of the apps finds it.
      await b.nodes.write({ type: "StrutApp", data: { name: "ledger", title: "Month end", description: "Every invoice of the month, what was paid and what is still owed, for whoever closes the books" } });
      await b.nodes.writeMany(Array.from({ length: PICKED.seedsMax * 2 }, (_, i) => ({ type: "Concept", data: { name: `ledger ${i}`, description: "ledger", docs: "ledger" } })));
      for (let i = 0; i < 3000; i += 500) {
        await b.nodes.writeMany(Array.from({ length: 500 }, (_, k) => ({ type: "StrutRun", data: { run_id: `busy-${i + k}`, workflow_name: "ledger", run_status: "success", started_at: 1766000000, input_preview: "ledger" } })));
      }
      if (b.kind === "neo4j") await b.bolt.run("CALL db.awaitIndexes(60)");
      played = decisions({ relevant: { ledger: 0.9 } });
      const out = await run({ message: "is ledger ok?", rootMs: 60_000 });
      assert.match(out.text, /\n- app "Month end" \(ledger\)/, JSON.stringify(played.asked[0]?.state.candidates.map((c: any) => c.name)));
    } finally {
      if (b !== shared) await tb.close(b);
      b = shared;
    }
  });

  it("the root is read before the pick's searches join the line, which are not made where there is none", async () => {
    const reads: string[] = [];
    const reader = new Proxy(b.reader, {
      get: (r: any, k) =>
        typeof r[k] !== "function"
          ? r[k]
          : async (...a: unknown[]) => {
              const out = await r[k](...a);
              if (k === "search") reads.push("search ended");
              return out;
            },
    });
    const searching = new Proxy(reader, { get: (r: any, k) => (k === "search" ? (p: unknown) => (reads.push("search"), r.search(p)) : k === "getNodeByKey" ? async (...a: unknown[]) => { const n = await r.getNodeByKey(...a); reads.push("root"); return n; } : r[k]) });
    const graph = new Proxy(b, { get: (g: any, k) => (k === "reader" ? searching : typeof g[k] === "function" ? g[k].bind(g) : g[k]) });
    played = decisions({ relevant: ALL });
    assert.ok((await run({}, ctxOf(services({ graph })))).text.includes("Checkout desk"));
    assert.ok(reads.lastIndexOf("root") < reads.indexOf("search") && reads.includes("search"), reads.join(", "));
    reads.length = 0;
    assert.equal((await run({ name: "No such root" }, ctxOf(services({ graph })))).text, "");
    assert.ok(!reads.includes("search"), reads.join(", "));
  });

  it("no read of the always-loaded part holds a turn past its bound", async (t) => {
    const warned: string[] = [];
    t.mock.method(console, "warn", (...a: unknown[]) => void warned.push(a.join(" ")));
    const timed = async (graph: unknown) => {
      const started = Date.now();
      const out = await run({ picked: false, rootMs: 3000 }, ctxOf(services({ graph })));
      assert.ok(Date.now() - started < MEMORY.rootMs, `${Date.now() - started} ms`);
      return out;
    };
    const event = (await b.nodes.write({ type: "Concept", data: { name: "The launch", docs: "What happened." } }, "create")).ref_id;
    await b.edges.write({ edge: "PARENT_OF", source_ref_id: refs["Recent Events"]!, target_ref_id: event });
    // The root's own read lists what is under each page; the second read of these names puts them in order.
    let reads = 0;
    const [unordered, rootless] = await Promise.all([
      timed(hung("neighbors", (ref) => ref === refs["Recent Events"] && ++reads > 1)),
      timed(hung("neighbors", (ref) => ref === refs["Organization"])),
    ]);
    assert.ok(unordered.text.includes("under it: The launch"), unordered.text);
    assert.deepEqual([rootless.text, rootless.hash], ["", ""]);
    assert.ok(warned.some((w) => w.includes('the order of "Recent Events" was not read in time')) && warned.some((w) => w.includes('"Organization" was not read in time')), warned.join("\n"));
  });

  it("finds what the message names however many of its runs match too", async () => {
    await b.nodes.writeMany(Array.from({ length: 200 }, (_, i) => ({ type: "StrutRun", data: { run_id: `c-${i}`, workflow_name: "checkout", run_status: "error", summary: "checkout is broken", started_at: 1766100000 + i } })));
    if (b.kind === "neo4j") await b.bolt.run("CALL db.awaitIndexes(60)");
    played = decisions({ relevant: ALL });
    assert.ok((await run()).text.includes('- app "Checkout desk"'));
  });

  it("a page too long to come whole is a line, and not opened", async () => {
    await b.nodes.update(refs["refunds"]!, { set: { docs: `REFUND DOCS: ${"word ".repeat(1000)} and the rule at its end.` } });
    played = decisions({ relevant: ALL, next: ["Sell online"] });
    const out = await run({ inline: 1 });
    assert.ok(out.text.includes('- Concept "Refunds": How refunds work. (') && !out.text.includes("REFUND DOCS"), out.text);
    assert.ok(out.text.includes("GOAL DOCS"), "the next that fits comes whole");
    assert.deepEqual(openedBy(out), [["Organization", true], ["Sell online", true]]);
  });

  it("a page the turn has already is not picked", async () => {
    played = decisions({ relevant: ALL, next: ["Sell online"] });
    await b.nodes.update(refs["goal"]!, { set: { step: "job/recent" } }); // a list of Recent Work, in the turn beside this
    const out = await run({ have: ["refunds", "", null] });
    assert.ok(!out.text.includes('"Refunds"') && !out.text.includes("GOAL DOCS") && out.text.includes('"Shipping"'), out.text);
  });

  it("a paused run's pick does not wait at the pause: its step answers by its time", async () => {
    played = decisions({ relevant: ALL });
    let asked = 0;
    const control = { state: "paused", checkpoint: () => (asked++, new Promise(() => {})) };
    assert.ok((await run({}, ctxOf(services(), { control }))).text.includes("Checkout desk"));
    assert.equal(asked, 0);
  });

  it("a short reply is judged and searched with the exchange before it", async () => {
    const thread = new MemorySessionStore();
    const record: NewTurn = { workflow: "orchestrator", runId: "r", path: "turn", provider: "anthropic", model: "anthropic/x", routed: false, exchange: exchangeOf("the checkout is broken", { text: "Shall I look?" }) };
    await thread.appendTurn("s1", { system: "sys", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }], record });
    played = decisions({ relevant: ALL });
    const out = await run({ session: "s1", message: "yes, do it" }, ctxOf(services({ sessions: sessionsCapability(thread) })));
    assert.ok(out.text.includes("Checkout desk"), out.text);
    assert.ok(played.asked[0]!.state.goal.startsWith("yes, do it\n") && played.asked[0]!.state.goal.includes("They were answered: Shall I look?"));
  });

  it("an app's date is its live version's, whatever was written on the app since", async () => {
    refs["v1"] = (await b.nodes.write({ type: "StrutAppVersion", data: { name: "checkout", content_hash: "h1", published_at: Date.UTC(2025, 0, 5) / 1000 } })).ref_id;
    await b.edges.write({ edge: "ACTIVE_VERSION", source_ref_id: refs["app"]!, target_ref_id: refs["v1"]! });
    await b.nodes.update(refs["app"]!, { set: { description: "Where orders are paid now" } });
    played = decisions({ relevant: ALL });
    assert.match((await run()).text, /- app "Checkout desk"[^\n]*2025-01-05, ref /);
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
    assert.deepEqual(Object.keys(alone).sort(), ["carry", "hash", "ids", "sent", "text"], "a language model never stands in unasked");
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
    const use = async (week: string | null) => void (await b.nodes.update(refs["app"]!, week ? { set: { [PICKED.use]: week } } : { remove: [PICKED.use] }));
    const lineIn = async (extra: Record<string, unknown> = {}) => {
      played?.restore();
      played = decisions({ relevant: ALL });
      return (await run({}, ctxOf(services(), extra))).text.split("\n").find((l) => l.startsWith('- app "Checkout desk"'))!;
    };
    assert.ok((await lineIn()).includes("Where orders are paid. (Ada Park's"));
    await use("4 people opened it or did something in it on 6 of the last 7 days");
    assert.ok((await lineIn()).includes("Where orders are paid. 4 people opened it or did something in it on 6 of the last 7 days. (Ada Park's"));
    // The sentence is of today: a past job's case has the app without it.
    const trial = { case: "c", claims: [] };
    assert.ok((await lineIn({ trial: { ...trial, cut: await cutNow() } })).includes("Where orders are paid. (Ada Park's"));
    assert.ok((await lineIn({ trial })).includes("4 people opened it"));
    await use(null);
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

  it("offers an error and the job that caused it, no version, and nothing of a job a test ran as", async () => {
    const add = async (type: string, data: Record<string, unknown>) => (await b.nodes.write({ type, data })).ref_id;
    const link = (edge: string, source_ref_id: string, target_ref_id: string) => b.edges.write({ edge, source_ref_id, target_ref_id });
    const at = 1766100000;
    const error = await add("Error", { error_key: "e1", title: "The total is missing", error_kind: "page", error_place: "app:checkout", error_message: "no total", first_seen_at: at, last_seen_at: at, seen_count: 3 });
    await link("ABOUT", error, refs["app"]!);
    await link("CAUSED", refs["job"]!, error);
    const version = await add("StrutAppVersion", { name: "checkout", version_label: "v1", content_hash: "h1", published_at: at });
    await link("VERSION_OF", version, refs["app"]!);
    await link("PUBLISHED", refs["job"]!, version);
    const test = trialJobId("t0123456789");
    const job = await add("StrutJob", { job_id: test, title: "The checkout is broken, tested", started_at: at });
    await link("HAS_ARTIFACT", job, await add("StrutArtifact", { job_id: test, artifact_id: "a1", title: "The checkout, tested" }));
    await link("STARTED", refs["ada"]!, job);
    played = decisions({ relevant: { ...ALL, "The total is missing": 0.9 }, next: ["Ada Park", "checkout"] });
    const { text } = await run();
    const offered = played.asked.flatMap((a) => a.state.candidates) as Array<{ type: string; name: string }>;
    assert.deepEqual(offered.filter((c) => c.type.endsWith("Version") || c.name.endsWith("tested")), []);
    assert.match(text, /\n- error "The total is missing": no total\. \([^)]*ref [^)]+\)/);
    assert.match(text, /\n- job "Tidy the invoices"/);
  });
});
