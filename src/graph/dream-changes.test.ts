/**
 * What the dream reads from the graph (`dream/changes`), and the tools it
 * writes with, over a graph of its own on both engines: the records the
 * source pages name by when they changed, how the tree was used, `about`,
 * and deleting a page. No model. The whole dream is dream.test.ts's.
 */
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessedNodesOf, type RunEvent, type RunSummary, type StepContext } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import { registerTypes } from "../apps/graph-types.js";
import { MEMORY_CONCEPTS, ORGANIZATION_CONCEPTS, SHIPPED_CONCEPTS, STRUT_CONCEPTS, seedConcepts } from "../concept-seed.js";
import { createConceptSources } from "../concept-sources.js";
import { createKnowledge, type KnowledgeCapability, type KnowledgeDeps } from "../knowledge.js";
import type { PrChecksCapability } from "../pr-checks.js";
import { MemoryRunStore } from "../store.js";
import type { GraphBackend } from "./backend.js";
import { seedStrutDomain } from "./schema-seed.js";
import { graphView, parseGraphReaders } from "./scope.js";
import { testBackends } from "./test-util.js";
import changesStep, { type ChangedType } from "../steps/lib/dream/changes.js";
import doneStep from "../steps/lib/dream/done.js";
import { readState, type ChangesMark } from "../steps/lib/dream/_state.js";
import type { TreeUse } from "../steps/lib/dream/_use.js";
import prChecks from "../steps/lib/job/pr-checks.js";
import addPage from "../steps/lib/knowledge/add-page.js";
import deletePage from "../steps/lib/knowledge/delete-page.js";
import editPage from "../steps/lib/knowledge/edit-page.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = Date.UTC(2026, 11, 1, 12);

type Changes = { count: number; read: ChangedType[]; text: string; sources: string; use?: TreeUse; mark: ChangesMark; skipped?: string[] };

for (const tb of testBackends()) describe(`what the dream reads from the graph on ${tb.name}`, { skip: tb.skip }, () => {
  let b: GraphBackend;
  let dir = "";
  let refs: Record<string, string>;
  let store: MemoryRunStore;
  let knowledge: KnowledgeCapability;

  /** The clock every write and read here goes by. */
  const at = (ms: number) => mock.timers.setTime(T0 + ms);
  before(async () => {
    b = await tb.open();
  });
  after(() => tb.close(b));
  beforeEach(async () => {
    await tb.wipe(b);
    if (b.kind === "neo4j") await seedStrutDomain(b);
    b.schemas.invalidate();
    dir = await mkdtemp(join(tmpdir(), "strut-dream-changes-"));
    store = new MemoryRunStore();
    knowledge = createKnowledge({ graph: b, store, claims: {}, verifier: {} } as unknown as KnowledgeDeps);
    mock.timers.enable({ apis: ["Date"], now: T0 - 2 * DAY });
    refs = {};
    for (const o of await seedConcepts(b, [STRUT_CONCEPTS, ORGANIZATION_CONCEPTS, MEMORY_CONCEPTS])) refs[o.name] = o.ref_id!;
    at(0);
  });
  afterEach(async () => {
    mock.timers.reset();
    await rm(dir, { recursive: true, force: true });
  });

  const add = async (key: string, type: string, data: Record<string, unknown>) => (refs[key] = (await b.nodes.write({ type, data }, "upsert")).ref_id);
  const link = (source: string, edge: string, target: string, properties?: Record<string, unknown>) => b.edges.write({ edge, source_ref_id: refs[source]!, target_ref_id: refs[target]!, ...(properties ? { properties } : {}) });
  /** A source page a package ships, and the type it names. */
  async function sourceFor(page: string, type: string, attributes: Record<string, string>) {
    await registerTypes(b, [{ type, attributes: { name: "string", ...attributes }, node_key: "name", title_key: "name", index: ["name"] } as never], []);
    b.schemas.invalidate();
    await add(page, "Concept", { name: page, description: `what ${type} says`, docs: `${page.toUpperCase()} DOCS`, types: [type] });
    await link("Dream", "PARENT_OF", page);
  }
  const ctxOf = (extra: Record<string, unknown> = {}, services: Record<string, unknown> = {}) =>
    ({
      runId: "r",
      path: "dream/changes",
      services: { graph: b, dataDir: dir, knowledge, conceptSources: createConceptSources({ graph: b, dataDir: dir, own: SHIPPED_CONCEPTS }), ...services },
      ...extra,
    }) as unknown as StepContext<StrutCapabilities>;
  const read = async (cfg: Record<string, unknown> = {}, ctx = ctxOf()) => (await changesStep.run(changesStep.input.parse({ tree: "Organization", ...cfg }), ctx)) as Changes;
  const done = (mark: ChangesMark) => doneStep.run(doneStep.input.parse({ tree: "Organization", cursor: {}, changes: mark }), ctxOf());
  const shape = (r: Changes) => r.read.map((t) => [t.source, t.node_type, t.records.map((x) => x.title)]);

  const job = (id: string, title: string, more: Record<string, unknown> = {}) => add(id, "StrutJob", { job_id: id, title, started_at: T0 / 1000, ...more });

  it("reads the types the sources name, newest change first, each with its own values and what it links to one hop out", async () => {
    await add("ada", "Person", { name: "Ada Park", actor: "ada-c1" });
    await job("j1", "Invoices by month", { summary: "Sorted, and one page each", log_ref: "/jobs/j1", run_count: 3 });
    await link("ada", "STARTED", "j1");
    await add("run", "StrutRun", { run_id: "run-1", workflow_name: "job", run_status: "success", started_at: T0 / 1000 });
    await link("run", "IN_JOB", "j1");
    at(5 * MIN);
    await add("a1", "StrutArtifact", { job_id: "j1", artifact_id: "pr", kind: "pull_request", title: "Group invoices", url: "https://example.com/pull/7", pr_state: "merged", delivered_at: T0 / 1000 });
    await link("j1", "HAS_ARTIFACT", "a1");
    at(6 * MIN);
    await job("j2", "Tidy the store");
    await add("Tides", "Concept", { name: "Tides", description: "of a type no graph has", docs: "…", types: ["TideTable"] });
    await link("Dream", "PARENT_OF", "Tides");
    // A Concept written meanwhile is no source's record: the dream does not read its own pages back.
    await add("own", "Concept", { name: "A lesson", docs: "What was learned." });

    at(30 * MIN);
    const r = await read();
    assert.deepEqual(shape(r), [
      ["Finished Work", "StrutJob", ["Tidy the store", "Invoices by month"]],
      ["Finished Work", "StrutArtifact", ["Group invoices"]],
    ]);
    assert.equal(r.count, 3);
    assert.ok(r.skipped!.includes("TideTable"), "a type this graph does not have is named and passed over");
    const [, invoices] = r.read[0]!.records;
    assert.equal(invoices!.at, "2026-12-01T12:00Z");
    assert.deepEqual(invoices!.values, { summary: "Sorted, and one page each", started_at: "2026-12-01T12:00Z", run_count: "3" }, "what it says for itself: no id, no log's place, its title once");
    assert.deepEqual(
      invoices!.links.map((l) => [l.edge, l.out, l.node_type, l.title]).sort(),
      [["HAS_ARTIFACT", true, "StrutArtifact", "Group invoices"], ["STARTED", false, "Person", "Ada Park"]],
      "never the runs under it",
    );
    assert.equal(r.read[1]!.records[0]!.values["pr_state"], "merged", "whether it landed");

    assert.match(r.text, new RegExp(`^FROM "Finished Work":\\n\\n\\[job "Tidy the store" · changed 2026-12-01T12:06Z · ref ${refs["j2"]}\\]\\nstarted_at: 2026-12-01T12:00Z\\n\\n\\[job "Invoices by month"`));
    assert.ok(r.text.includes(`HAS_ARTIFACT artifact "Group invoices" (ref ${refs["a1"]})`) && r.text.includes(`person "Ada Park" (ref ${refs["ada"]}) STARTED this`), r.text);
    // The page of each source that has something, and no other, is in the prompt and read as opened.
    assert.ok(r.sources.includes('"Finished Work" Concept') && r.sources.includes("How work ended is in whether it landed."), r.sources);
    assert.ok(!r.sources.includes("The material is use"));
    assert.deepEqual((accessedNodesOf(r) ?? []).map((n) => [n.name, !!n.version]), [["Finished Work", true]]);
  });

  it("a package takes part with a page of its own, and the newest `limit` of a type are read: the rest are counted", async () => {
    await sourceFor("Hearings", "Hearing", { outcome: "?string", docket_id: "?string" });
    for (let i = 1; i <= 5; i++) {
      at(i * MIN);
      await add(`h${i}`, "Hearing", { name: `Hearing ${i}`, outcome: "o".repeat(400), docket_id: `d-${i}` });
    }
    at(30 * MIN);
    const r = await read({ limit: 2 });
    assert.deepEqual(shape(r), [["Hearings", "Hearing", ["Hearing 5", "Hearing 4"]]]);
    assert.equal(r.read[0]!.older, 3);
    assert.ok(r.text.endsWith("(3 older hearing records changed too, not shown)"), r.text.slice(-200));
    const { values } = r.read[0]!.records[0]!;
    assert.deepEqual(Object.keys(values), ["outcome"]);
    assert.ok(values["outcome"]!.length <= 301, "a long value is cut");
    assert.ok(r.sources.includes("HEARINGS DOCS"));
    assert.equal((await read()).read[0]!.records.length, 5);
    assert.deepEqual(shape(await read({ sources: "Nowhere" })), [], "no such Concept: no source");
  });

  it("nothing is marked until dream/done: a dream that failed reads the same again, and after one that finished only what changed since", async () => {
    await job("j1", "First");
    at(5 * MIN);
    // Written less than ten minutes before the read: it waits, since one stored just after the read would be missed.
    assert.deepEqual([(await read()).count, (await read()).text], [0, ""]);
    at(30 * MIN);
    const first = await read();
    assert.deepEqual(shape(await read()), shape(first), "nothing is marked by reading");
    assert.equal(await readState(dir, "Organization"), null);
    assert.equal(first.mark.at, new Date(T0 + 20 * MIN).toISOString());
    await done(first.mark);
    assert.equal((await readState(dir, "Organization"))!.changes, first.mark.at);

    // Nothing changed since: nothing at all is handed over, and with no turns either no model is called.
    const quiet = await read();
    assert.deepEqual([quiet.count, quiet.read, quiet.text, quiet.sources, quiet.use], [0, [], "", "", undefined]);
    assert.equal(accessedNodesOf(quiet), undefined, "and no Concept is read as opened");

    // Another tree's dream has marks of its own.
    assert.equal((await read({ tree: "Personal" })).count, 1);

    at(60 * MIN);
    await job("j2", "Second");
    await b.nodes.update(refs["j1"]!, { set: { summary: "Done after all" } });
    at(90 * MIN);
    const next = await read();
    assert.deepEqual(shape(next).map(([, , t]) => (t as string[]).slice().sort()), [["First", "Second"]], "one made, one changed");
    await done(next.mark);
    await done(first.mark);
    assert.equal((await readState(dir, "Organization"))!.changes, next.mark.at, "a mark never moves back");
  });

  it("the first dream reads the last days only", async () => {
    mock.timers.setTime(T0 - 20 * DAY);
    await job("old", "Long ago");
    at(0);
    await job("j1", "This week");
    at(30 * MIN);
    assert.deepEqual(shape(await read({ days: 14 })), [["Finished Work", "StrutJob", ["This week"]]]);
    assert.deepEqual(shape(await read({ days: 30 })), [["Finished Work", "StrutJob", ["This week", "Long ago"]]]);
  });

  it("strut's own scheduled work is left out: what the dream's last run left is no news to it", async () => {
    await sourceFor("Days", "DayOfUse", { runs: "?int" });
    await registerTypes(b, [], [["DayOfUse", "ABOUT", "StrutWorkflow"], ["DayOfUse", "ABOUT", "StrutApp"]]);
    b.schemas.invalidate();
    await add("dream", "StrutWorkflow", { name: "dream" });
    await add("digest", "StrutWorkflow", { name: "weekly-digest" });
    await add("store", "StrutApp", { name: "store", title: "Store front" });
    for (const [i, about] of ["dream", "digest", "store"].entries()) {
      at(i * MIN);
      await add(`day-${about}`, "DayOfUse", { name: `${about} 2026-12-01`, runs: 4 });
      await link(`day-${about}`, "ABOUT", about);
    }
    at(30 * MIN);
    const r = await read();
    assert.deepEqual(shape(r), [["Days", "DayOfUse", ["store 2026-12-01", "digest 2026-12-01"]]]);
    assert.equal(r.read[0]!.older, undefined, "what is left out is not counted as older");
    assert.ok(r.text.includes(`ABOUT app "Store front" (ref ${refs["store"]})`), r.text);
  });

  it("types a server hides from this reader are named, not read: a personal strut's jobs do not read strut's own records", async () => {
    await job("j1", "First");
    at(30 * MIN);
    const lists = parseGraphReaders({ jobs: { namespaces: [b.namespace], exclude_domains: ["Strut"] } });
    const r = await read({}, ctxOf({ workflow: "dream" }, { graph: graphView(b, lists) }));
    assert.equal(r.count, 0);
    assert.deepEqual(r.skipped!.filter((t) => t.startsWith("Strut")), ["StrutJob", "StrutArtifact", "StrutProposal"]);
  });

  // ── how the tree is used ────────────────────────────────────────────────

  let n = 0;
  /** A turn that had `kept` picked for it and opened `opened`; `kept` undefined: nothing was picked. */
  function turn(ms: number, kept: string[] | undefined, opened: string[] = [], o: Partial<RunSummary> & { of?: string } = {}) {
    const { of = "orchestrator", ...more } = o;
    const id = String(T0 + ms + n++);
    const startedAt = new Date(T0 + ms).toISOString();
    const ev = (e: Partial<RunEvent>): RunEvent => ({ ts: startedAt, runId: id, path: of, type: "step.end", ...e }) as RunEvent;
    const concept = (name: string) => ({ ref_id: refs[name] ?? name, node_type: "Concept", name, version: "v" });
    store.events.set(`${of}/${id}`, [
      ev({ type: "run.start" }),
      ev({ path: `${of}/memory`, stepType: "context/memory", output: { text: "…", ...(kept ? { kept: [...kept.map((name) => ({ ref_id: refs[name], node_type: "Concept", name })), { ref_id: "x", node_type: "StrutApp", name: "store" }] } : {}) }, nodes: [concept("Organization")] }),
      ...(opened.length ? [ev({ path: `${of}/turn`, stepType: "agent", nodes: opened.map(concept) })] : []),
    ]);
    store.summaries.set(`${of}/${id}`, { runId: id, workflow: of, status: "success", startedAt, ...more } as RunSummary);
  }
  const page = async (name: string, parent: string, ms = 0) => {
    mock.timers.setTime(T0 + ms);
    await add(name, "Concept", { name, description: `about ${name}`, docs: `${name}.` });
    await link(parent, "PARENT_OF", name);
  };

  it("counts the turns that used each Concept, picked or opened, off the runs' logs: no trial, no other branch, none nothing was picked for", async () => {
    await page("Refunds", "Goals");
    await page("Shipping", "Goals");
    turn(-DAY, ["Refunds"]);
    turn(1 * MIN, ["Refunds"], ["Shipping", "Refunds"]);
    turn(2 * MIN, ["Refunds"], [], { of: "job" });
    turn(3 * MIN, [], []);
    turn(4 * MIN, undefined, ["Shipping"]);
    turn(5 * MIN, ["Shipping"], [], { trial: { experiment: "e", case: "c" } as never });
    turn(6 * MIN, ["Shipping"], [], { branch: "try" });
    turn(50 * MIN, ["Shipping"]);
    const used = await knowledge.used({ since: new Date(T0).toISOString(), until: new Date(T0 + 40 * MIN).toISOString() });
    assert.equal(used.turns, 3);
    assert.equal(used.first, new Date(T0 + MIN).toISOString());
    assert.deepEqual(used.concepts["Refunds"], { turns: 2, last: new Date(T0 + 2 * MIN).toISOString() });
    assert.deepEqual(used.concepts["Shipping"], { turns: 1, last: new Date(T0 + MIN).toISOString() });
    assert.equal(used.concepts["store"], undefined, "Concepts alone");

    const tree = (await knowledge.tree("Organization"))!;
    assert.deepEqual(
      tree.map((c) => [c.name, c.parents, c.under]).sort(),
      [["Goals", ["Organization"], 2], ["Organization", [], 2], ["Recent Events", ["Organization"], 0], ["Refunds", ["Goals"], 0], ["Shipping", ["Goals"], 0]],
    );
    assert.equal(tree.find((c) => c.name === "Refunds")!.changed, T0);
    assert.equal(await knowledge.tree("Nowhere"), null);
  });

  it("hands over how the tree was used once a day, beside something to learn from: what turns used, and what none has for a month once the record is that long", async () => {
    await page("Refunds", "Goals", -60 * DAY);
    await page("Forgotten", "Goals", -50 * DAY);
    await page("Fresh", "Goals", -2 * DAY);
    at(0);
    turn(-3 * DAY, ["Refunds"], ["Goals"]);
    turn(-2 * DAY, ["Refunds"]);

    // Nothing to learn from: use alone calls no model.
    assert.equal((await read()).use, undefined);
    const first = await read({ turns: 1 });
    assert.deepEqual([first.use!.turns, first.use!.used.map((u) => [u.name, u.turns, u.parents]), first.use!.unused], [2, [["Refunds", 2, ["Goals"]], ["Goals", 1, ["Organization"]]], []], "three days of record: what is unused is not known yet");
    assert.equal(first.text, `HOW THIS TREE WAS USED. 2 turns since 2026-11-17, and in how many of them each Concept was picked or opened:\n- "Refunds" (ref ${refs["Refunds"]}, under "Goals"): 2\n- "Goals" (ref ${refs["Goals"]}, under "Organization"): 1`);
    await done(first.mark);

    at(2 * 60 * MIN);
    turn(60 * MIN, ["Refunds"]);
    assert.equal((await read({ turns: 1 })).use, undefined, "said today already");
    at(DAY);
    const second = await read({ turns: 1 });
    assert.deepEqual([second.use!.turns, second.use!.used.map((u) => u.name)], [1, ["Refunds"]], "only the turns since");
    await done(second.mark);
    assert.deepEqual((await readState(dir, "Organization"))!.use!.last, { Refunds: new Date(T0 + 60 * MIN).toISOString(), Goals: new Date(T0 - 3 * DAY).toISOString() });

    // A month of record: the page no turn used is named; the shipped ones, one with others under it, and a new one are not.
    at(31 * DAY);
    turn(5 * DAY, ["Refunds"]);
    turn(30 * DAY, ["Fresh"]);
    const later = await read({ turns: 1 });
    assert.deepEqual([later.use!.used.map((u) => u.name), later.use!.unused.map((u) => [u.name, u.parents])], [["Fresh", "Refunds"], [["Forgotten", ["Goals"]]]]);
    assert.ok(later.text.includes(`Used in no turn for a month:\n- "Forgotten" (ref ${refs["Forgotten"]}, under "Goals"), last changed 2026-10-12`), later.text);

    // Another month with no turn picked for: that says nothing about the pages.
    await done(later.mark);
    at(70 * DAY);
    assert.equal((await read({ turns: 1 })).use, undefined);
  });

  // ── what it writes with ─────────────────────────────────────────────────

  const aboutOf = async (name: string) =>
    (await b.reader.neighbors(refs[name]!, { edge_types: ["ABOUT"] })).edges.filter((e) => e.source === refs[name]).map((e) => e.target).sort();

  it("`about` links a page to the records it is about, on the two page steps: only with the write, and never moving the record", async () => {
    await job("j1", "First");
    await job("j2", "Second");
    at(30 * MIN);
    const add1 = (await addPage.run(
      addPage.input.parse({ source_ref_id: refs["Recent Events"], edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "The price field was renamed", description: "Ask the store first", docs: "It broke the store." }, about: [refs["j1"], "nope"] }),
      ctxOf({ actor: "dream" }),
    )) as Record<string, any>;
    assert.equal(add1["status"], "Success", JSON.stringify(add1));
    assert.deepEqual(add1["about"], [refs["j1"]]);
    assert.match(add1["about_failed"], /^Not linked: nope \(.*\)\. The Concept itself was written\.$/);
    refs["event"] = (await knowledge.tree("Recent Events"))!.find((c) => c.name === "The price field was renamed")!.ref_id;
    assert.deepEqual(await aboutOf("event"), [refs["j1"]]);

    // Beside a change, and alone.
    const edit = (cfg: Record<string, unknown>) => editPage.run(editPage.input.parse(cfg), ctxOf()) as Promise<Record<string, any>>;
    const changed = await edit({ ref_id: refs["event"], edits: [{ old: "It broke the store.", new: "It broke the store for a day." }], about: [refs["j2"]] });
    assert.deepEqual([changed["status"], changed["about"]], ["Success", [refs["j2"]]], JSON.stringify(changed));
    const again = await edit({ ref_id: refs["event"], about: [refs["j2"], refs["j1"]] });
    assert.deepEqual(again["about"], [refs["j2"], refs["j1"]], JSON.stringify(again));
    assert.deepEqual(await aboutOf("event"), [refs["j1"], refs["j2"]].sort(), "linked once");
    // One that did not land links nothing; a page from git is not this server's to say more about.
    const refused = await edit({ ref_id: refs["event"], edits: [{ old: "not there", new: "x" }], about: [refs["Goals"]!] }).catch((e: Error) => ({ status: e.message }));
    assert.notEqual(refused["status"], "Success");
    assert.equal((await edit({ ref_id: refs["Goals"], about: [refs["j1"]] }))["status"], "skipped");
    assert.deepEqual([await aboutOf("event"), await aboutOf("Goals")], [[refs["j1"], refs["j2"]].sort(), []]);

    // The records are as they were: linking them hands the next dream nothing. And read again, a record says what is about it.
    const card = await addPage.describe!(addPage.input.parse({ source_ref_id: refs["Goals"], edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "X" }, about: [refs["j1"]] }) as never, ctxOf());
    assert.ok(card!.fields?.some((f) => f.label === "About" && f.value === "First"), JSON.stringify(card));
    const r = await read();
    assert.deepEqual(r.read[0]!.records.map((x) => x.at), ["2026-12-01T12:00Z", "2026-12-01T12:00Z"]);
    assert.ok(r.text.includes(`Concept "The price field was renamed" (ref ${refs["event"]}) ABOUT this`), r.text);
  });

  it("knowledge/delete-page takes out one Concept of the tree, and refuses the rest", async () => {
    await page("Refunds", "Goals");
    await page("Late refunds", "Refunds");
    await job("j1", "First");
    const drop = (ref: string) => deletePage.run(deletePage.input.parse({ ref_id: ref, reason: "nothing used it" }), ctxOf()) as Promise<Record<string, any>>;
    for (const [ref, why] of [
      [refs["j1"]!, /only a Concept is deleted here/],
      ["nope", /no Concept has the ref_id nope/],
      [refs["Recent Events"]!, /comes from git/],
      [refs["Refunds"]!, /Refunds has Concepts under it/],
    ] as const) {
      const out = await drop(ref);
      assert.equal(out["status"], "refused", JSON.stringify(out));
      assert.match(out["note"], why);
    }
    await add("alone", "Concept", { name: "Alone", docs: "x" });
    assert.match((await drop(refs["alone"]!))["note"], /Alone is a root/);
    assert.equal((await drop(refs["Late refunds"]!))["status"], "Success");
    assert.equal((await drop(refs["Refunds"]!))["status"], "Success", "a leaf now");
    assert.deepEqual((await knowledge.tree("Goals"))!.map((c) => c.name), ["Goals"]);
    assert.equal((await deletePage.describe!({ ref_id: refs["Goals"]!, reason: "why" }, ctxOf()))!.title, "Delete Concept: Goals");
  });

  it("job/pr-checks keeps on the artifact's node how its pull request ended, and a later delivery of it leaves that", async () => {
    const artifact = { job_id: "j/1", artifact_id: "pr", kind: "pull_request", title: "Group invoices" };
    await add("a1", "StrutArtifact", artifact);
    const over = [{ job: "j/1", artifact: "pr", state: "merged" as const }, { job: "j/1", artifact: "never-projected", state: "closed" as const }];
    const cap: PrChecksCapability = { check: async () => ({ jobs: 1, sent: 0, over }) };
    const check = () => prChecks.run(prChecks.input.parse({}), ctxOf({}, { prChecks: cap }));
    at(30 * MIN);
    assert.deepEqual(await check(), { jobs: 1, sent: 0 }, "the pass's own answer, as before");
    const node = () => b.reader.getNode(refs["a1"]!);
    assert.equal((await node())!.properties["pr_state"], "merged");
    const changed = Number((await node())!.properties["updated_at"]);
    at(60 * MIN);
    await check();
    assert.equal(Number((await node())!.properties["updated_at"]), changed, "said once: a later pass changes nothing");
    await add("a1", "StrutArtifact", { ...artifact, summary: "Again" });
    assert.equal((await node())!.properties["pr_state"], "merged");
  });
});
