/**
 * What the dream reads from the graph (`dream/changes`), and the tools it
 * writes with, over a graph of its own on both engines: the records the
 * source pages name by when they changed, what of them is new and what
 * waits, how the tree was used, which root it tends, and `about`. No model.
 * The whole dream is dream.test.ts's.
 */
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { accessedNodesOf, type Flow, type RunEvent, type RunSummary, type StepContext } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import { registerTypes } from "../apps/graph-types.js";
import { conceptFiles, hostConcepts, MEMORY_CONCEPTS, ORGANIZATION_CONCEPTS, SHIPPED_CONCEPTS, STRUT_CONCEPTS, seedConcepts } from "../concept-seed.js";
import type { PackageHome } from "../packages/installed.js";
import { createConceptSources } from "../concept-sources.js";
import { createKnowledge, renderKnowledgePage, USED_TURNS_SCAN, type KnowledgeCapability, type KnowledgeDeps } from "../knowledge.js";
import type { JobView } from "../job-index.js";
import type { PrChecksCapability, PrState } from "../pr-checks.js";
import { runWorkflow } from "../runner.js";
import { createRegistry } from "../steps/registry.js";
import { MemoryRunStore } from "../store.js";
import type { GraphBackend } from "./backend.js";
import { ensureJobNode } from "./projector.js";
import { seedStrutDomain } from "./schema-seed.js";
import { graphView, parseGraphReaders } from "./scope.js";
import { setNodeProps } from "./test-util.js";
import { testBackends } from "./test-util.js";
import changesStep, { type ChangedType } from "../steps/lib/dream/changes.js";
import doneStep from "../steps/lib/dream/done.js";
import rootStep from "../steps/lib/dream/root.js";
import { readState, type ChangesMark } from "../steps/lib/dream/_state.js";
import type { TreeUse } from "../steps/lib/dream/_use.js";
import prChecks from "../steps/lib/job/pr-checks.js";
import addPage from "../steps/lib/knowledge/add-page.js";
import deletePage from "../steps/lib/knowledge/delete-page.js";
import editPage from "../steps/lib/knowledge/edit-page.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 1, 12);

type Changes = { count: number; read: ChangedType[]; more?: true; text: string; sources: string; use?: TreeUse; mark: ChangesMark; skipped?: string[] };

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
    // No claims layer: a page reads with none on it.
    const claims = { reader: { claimedSubjects: async () => [] }, listClaims: async () => ({ ok: true, claims: [] }) };
    knowledge = createKnowledge({ graph: b, store, claims, verifier: {} } as unknown as KnowledgeDeps);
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
  /** A source page naming types: a package's, by its stamp, or one made here. */
  async function pageNaming(page: string, types: string[], from: "package" | "here" = "package") {
    await add(page, "Concept", { name: page, description: `what ${types} say`, docs: `${page.toUpperCase()} DOCS`, types, ...(from === "package" ? { unique_source_id: `pkg/acme/things/${page}.md@1` } : {}) });
    await link("Dream", "PARENT_OF", page);
  }
  /** A source page a package ships, and the type it names. */
  async function sourceFor(page: string, type: string, attributes: Record<string, string>, node_key = "name") {
    await registerTypes(b, [{ type, attributes: { name: "string", ...attributes }, node_key, title_key: "name", index: ["name"] } as never], []);
    b.schemas.invalidate();
    await pageNaming(page, [type]);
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
  /** The next dream, which finishes: the titles it was handed. */
  const dream = async (cfg: Record<string, unknown> = {}) => {
    const r = await read(cfg);
    await done(r.mark);
    return r.read.flatMap((t) => t.records.map((x) => x.title));
  };

  const job = (id: string, title: string, more: Record<string, unknown> = {}) => add(id, "StrutJob", { job_id: id, title, started_at: T0 / 1000, ...more });

  it("reads the types the sources name, in the order they changed, each with its own values and what it links to one hop out", async () => {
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
    await pageNaming("Tides", ["TideTable"]);
    // A Concept written meanwhile is no source's record: the dream does not read its own pages back.
    await add("own", "Concept", { name: "A lesson", docs: "What was learned." });

    at(30 * MIN);
    const r = await read();
    assert.deepEqual(shape(r), [
      ["Finished Work", "StrutJob", ["Invoices by month", "Tidy the store"]],
      ["Finished Work", "StrutArtifact", ["Group invoices"]],
    ]);
    assert.equal(r.count, 3);
    assert.ok(r.skipped!.includes("TideTable"), "a type this graph does not have is named and passed over");
    const [invoices] = r.read[0]!.records;
    assert.equal(invoices!.at, "2026-12-01T12:00Z");
    assert.deepEqual(invoices!.values, { summary: "Sorted, and one page each", started_at: "2026-12-01T12:00Z", run_count: "3" }, "what it says for itself: no id, no log's place, its title once");
    assert.deepEqual(
      invoices!.links.map((l) => [l.edge, l.out, l.node_type, l.title]).sort(),
      [["HAS_ARTIFACT", true, "StrutArtifact", "Group invoices"], ["STARTED", false, "Person", "Ada Park"]],
      "never the runs under it",
    );
    assert.equal(r.read[1]!.records[0]!.values["pr_state"], "merged", "whether it landed");

    assert.match(r.text, new RegExp(`^FROM "Finished Work":\\n\\n\\[job "Invoices by month" · changed 2026-12-01T12:00Z · ref ${refs["j1"]}\\]\\nsummary: Sorted`));
    assert.ok(r.text.includes(`\n\n[job "Tidy the store" · changed 2026-12-01T12:06Z · ref ${refs["j2"]}]\nstarted_at: 2026-12-01T12:00Z\n\n[artifact "Group invoices"`), r.text);
    assert.ok(r.text.includes(`HAS_ARTIFACT artifact "Group invoices" (ref ${refs["a1"]})`) && r.text.includes(`person "Ada Park" (ref ${refs["ada"]}) STARTED this`), r.text);
    // The page of each source that has something, and no other, is in the prompt and read as opened.
    assert.ok(r.sources.includes('"Finished Work" Concept') && r.sources.includes("How work ended is in whether it landed."), r.sources);
    assert.ok(!r.sources.includes("The material is use"));
    assert.deepEqual((accessedNodesOf(r) ?? []).map((n) => [n.name, !!n.version]), [["Finished Work", true]]);
  });

  it("a package takes part with a page of its own; over the cap the newest are read and the older ones come next time, none lost", async () => {
    await sourceFor("Hearings", "Hearing", { outcome: "?string", docket_id: "?string" });
    for (let i = 1; i <= 5; i++) {
      at(i * MIN);
      await add(`h${i}`, "Hearing", { name: `Hearing ${i}`, outcome: "o".repeat(400), docket_id: `d-${i}` });
    }
    at(30 * MIN);
    const r = await read({ limit: 2 });
    assert.deepEqual(shape(r), [["Hearings", "Hearing", ["Hearing 4", "Hearing 5"]]]);
    assert.deepEqual([r.more, r.read[0]!.more], [true, true]);
    assert.ok(r.text.startsWith('FROM "Hearings":\n\n(these are the newest hearing records no dream has read: older ones come next time)\n\n[hearing "Hearing 4"'), r.text.slice(0, 200));
    const { values } = r.read[0]!.records[0]!;
    assert.deepEqual(Object.keys(values), ["outcome"]);
    assert.ok(values["outcome"]!.length <= 301, "a long value is cut");
    assert.ok(r.sources.includes("HEARINGS DOCS"));
    assert.equal((await read()).read[0]!.records.length, 5);
    assert.deepEqual(shape(await read({ sources: "Nowhere" })), [], "no such Concept: no source");

    await done(r.mark);
    assert.deepEqual([await dream({ limit: 2 }), await dream({ limit: 2 }), await dream({ limit: 2 })], [["Hearing 2", "Hearing 3"], ["Hearing 1"], []]);
    assert.equal((await readState(dir, "Organization"))!.behind, undefined, "nothing is left");

    // Many written at once carry one stamp: they are walked one by one all the same.
    at(2 * HOUR);
    await b.nodes.writeMany([1, 2, 3, 4, 5].map((n) => ({ type: "Hearing", data: { name: `Batch ${n}`, outcome: "heard" } })));
    at(3 * HOUR);
    const batches = [await dream({ limit: 2 }), await dream({ limit: 2 }), await dream({ limit: 2 }), await dream({ limit: 2 })];
    assert.deepEqual([batches.map((x) => x.length), batches.flat().sort()], [[2, 2, 1, 0], [1, 2, 3, 4, 5].map((n) => `Batch ${n}`)]);
  });

  it("over the cap a dream is handed the NEWEST records, and the next ones what it left, newest first, after what is new: each once", async () => {
    await sourceFor("Hearings", "Hearing", { outcome: "?string" });
    for (let i = 1; i <= 6; i++) {
      at(i * HOUR);
      await add(`h${i}`, "Hearing", { name: `Hearing ${i}`, outcome: "heard" });
    }
    at(7 * HOUR);
    const first = await read({ limit: 2 });
    assert.deepEqual(shape(first), [["Hearings", "Hearing", ["Hearing 5", "Hearing 6"]]], "how things stand now, in the order they changed");
    // The point is past all of it, and the four before are one stretch left.
    assert.deepEqual(first.mark.points["Hearing"], { at: new Date(T0 + 7 * HOUR - 10 * MIN).toISOString() });
    assert.deepEqual(first.mark.left!["Hearing"], [{ from: { at: new Date(T0 - 14 * DAY + 7 * HOUR).toISOString() }, to: { at: new Date(T0 + 5 * HOUR).toISOString(), ref: refs["h5"] } }]);
    await done(first.mark);

    // Something happens before the next dream, and one that was left changes: those first, as they are now.
    at(8 * HOUR);
    await add("h7", "Hearing", { name: "Hearing 7", outcome: "heard" });
    at(8 * HOUR + MIN);
    await b.nodes.update(refs["h2"]!, { set: { outcome: "appealed" } });
    at(9 * HOUR);
    assert.deepEqual(await dream({ limit: 2 }), ["Hearing 7", "Hearing 2"]);
    // Then the newest of what was left, until none is.
    assert.deepEqual([await dream({ limit: 2 }), await dream({ limit: 2 }), await dream({ limit: 2 })], [["Hearing 3", "Hearing 4"], ["Hearing 1"], []]);
    assert.equal((await readState(dir, "Organization"))!.behind, undefined);
  });

  it("one still changing above the cap comes when it is due, and what the cap left is read meanwhile; what was left too long ago is let go", async () => {
    await sourceFor("Faults", "Fault", { message: "?string" });
    for (let i = 1; i <= 3; i++) {
      at(i * HOUR);
      await add(`f${i}`, "Fault", { name: `F${i}`, message: "down" });
    }
    at(4 * HOUR - 2 * MIN);
    await add("hot", "Fault", { name: "Hot", message: "down" });
    at(4 * HOUR);
    assert.deepEqual([await dream({ limit: 2 }), await dream({ limit: 2 }), await dream({ limit: 2 })], [["F2", "F3"], ["F1", "Hot"], []]);

    // Three from ten days ago and one from today: a dream that reads a week back never takes the old ones.
    await sourceFor("Hearings", "Hearing", { outcome: "?string" });
    mock.timers.setTime(T0 - 10 * DAY);
    for (const n of [1, 2, 3]) await add(`old${n}`, "Hearing", { name: `Old ${n}`, outcome: "heard" });
    at(5 * HOUR);
    await add("new", "Hearing", { name: "New", outcome: "heard" });
    at(6 * HOUR);
    const first = await read({ limit: 1, days: 14 });
    assert.deepEqual([shape(first), first.mark.left!["Hearing"]!.length], [[["Hearings", "Hearing", ["New"]]], 1]);
    await done(first.mark);
    const week = await read({ limit: 1, days: 7 });
    assert.deepEqual([week.count, week.more, week.mark.left!["Hearing"]], [0, undefined, []]);
    await done(week.mark);
    assert.equal((await readState(dir, "Organization"))!.behind, undefined);
  });

  it("the whole hand-over has a cap on its text: each type has its turn, and what does not fit comes next time", async () => {
    await sourceFor("Hearings", "Hearing", { outcome: "?string", next: "?string" });
    for (let i = 1; i <= 4; i++) {
      at(i * MIN);
      await job(`j${i}`, `Job ${i}`, { summary: "s".repeat(280) });
      await add(`h${i}`, "Hearing", { name: `Hearing ${i}`, outcome: "o".repeat(280) });
    }
    at(HOUR);
    const r = await read({ chars: 1600 });
    assert.deepEqual(shape(r), [["Finished Work", "StrutJob", ["Job 3", "Job 4"]], ["Hearings", "Hearing", ["Hearing 3", "Hearing 4"]]]);
    assert.ok(r.more && r.text.length < 2100, String(r.text.length));
    await done(r.mark);
    assert.deepEqual([await dream({ chars: 1600 }), await dream({ chars: 1600 })], [["Job 1", "Job 2", "Hearing 1", "Hearing 2"], []]);
    // One longer than all the room there is goes alone, so nothing is stuck behind it.
    at(2 * HOUR);
    await job("j5", "Job 5", { summary: "s".repeat(280) });
    await add("h5", "Hearing", { name: "Hearing 5", outcome: "o".repeat(280) });
    at(3 * HOUR);
    assert.deepEqual([await dream({ chars: 100 }), await dream({ chars: 100 }), await dream({ chars: 100 })], [["Job 5"], ["Hearing 5"], []]);
  });

  it("nothing is marked until dream/done: a dream that failed reads the same again, and after one that finished only what changed since", async () => {
    await job("j1", "First");
    at(30 * MIN);
    const first = await read();
    assert.deepEqual(shape(await read()), shape(first), "nothing is marked by reading");
    assert.equal(await readState(dir, "Organization"), null);
    assert.deepEqual(first.mark.points["StrutJob"], { at: new Date(T0 + 20 * MIN).toISOString() }, "one written just before the read may be stored just after it");
    await done(first.mark);
    assert.deepEqual((await readState(dir, "Organization"))!.changes, first.mark.points);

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
    assert.deepEqual((await readState(dir, "Organization"))!.changes, next.mark.points, "a mark never moves back");
  });

  it("a record still changing waits for one dream and no longer; read, it comes again at once for new words, once a day for counts, never for nothing", async () => {
    await sourceFor("Faults", "Fault", { message: "?string", seen_count: "?int", last_seen_at: "?datetime" });
    const fires = (ms: number, more: Record<string, unknown> = {}) => {
      at(ms);
      return add("f", "Fault", { name: "E_STORE", message: "the store is down", seen_count: 1 + Math.floor((ms + DAY) / (5 * MIN)), last_seen_at: (T0 + ms) / 1000, ...more });
    };
    // Every five minutes, and a dream every hour, a minute after one: always too recent.
    const day: string[][] = [];
    for (let h = 0; h < 26; h++) {
      for (let m = 0; m < 60; m += 20) await fires(h * HOUR + m * MIN);
      await fires(h * HOUR + 55 * MIN);
      at(h * HOUR + 56 * MIN);
      day.push(await dream());
    }
    assert.deepEqual(day.flatMap((t, h) => (t.length ? [h] : [])), [1, 25], "the second dream takes it as it stands, and a day later it is told again how often");

    // Something else about it changed: that is said at once.
    await fires(26 * HOUR, { message: "the store refused the card" });
    at(26 * HOUR + 30 * MIN);
    assert.deepEqual(await dream(), ["E_STORE"]);
    // Written again with nothing in it changed, whatever its date says.
    at(28 * HOUR);
    await setNodeProps(b, refs["f"]!, { updated_at: Date.now() });
    at(29 * HOUR);
    const same = await read();
    assert.deepEqual([same.count, same.more], [0, undefined]);
    await done(same.mark);
    assert.equal(same.mark.points["Fault"]!.at, new Date(T0 + 29 * HOUR - 10 * MIN).toISOString(), "and nothing is left behind it");
  });

  it("one that waits holds up no other: the rest are read, each once, and it comes when it is due", async () => {
    await sourceFor("Faults", "Fault", { message: "?string", seen_count: "?int" });
    const fault = (name: string, seen_count: number) => add(name, "Fault", { name, message: "down", seen_count });
    await fault("a", 1);
    at(HOUR);
    assert.deepEqual(await dream(), ["a"]);
    await fault("a", 2);
    at(2 * HOUR);
    await fault("b", 1);
    at(3 * HOUR);
    assert.deepEqual([await dream(), await dream()], [["b"], []], "the count on a waits for a day");
    at(4 * HOUR);
    await fault("c", 1);
    at(5 * HOUR);
    assert.deepEqual([await dream(), await dream()], [["c"], []]);
    at(25 * HOUR + MIN);
    assert.deepEqual([await dream(), await dream()], [["a"], []]);
  });

  it("a record kept per day is read once, when its day is over", async () => {
    // As the use of an app or a workflow is kept: one record a day, its key naming the day, written again every hour.
    await sourceFor("Use", "UseOfThing", { use_key: "string", use_day: "string", call_count: "?int" }, "useofthing-use_key-use_day");
    const pass = (thing: string, ms: number, calls: number) => {
      at(ms);
      const use_day = new Date(T0 + ms).toISOString().slice(0, 10);
      return add(`${thing} ${use_day}`, "UseOfThing", { name: `${thing} ${use_day}`, use_key: thing, use_day, call_count: calls });
    };
    const handedAt: Array<[number, string[]]> = [];
    // From noon on the 1st, three days: a dream half an hour after each write around midnight, and every six hours.
    for (let h = 0; h < 72; h++) {
      await pass("digest", h * HOUR, h + 1);
      if (h % 24 < 4) await pass("store", h * HOUR + MIN, h + 1);
      if (h % 6 && (h % 24 < 11 || h % 24 > 15)) continue;
      at(h * HOUR + 30 * MIN);
      const titles = await dream();
      if (titles.length) handedAt.push([h, titles.sort()]);
    }
    assert.deepEqual(
      handedAt,
      [
        [14, ["digest 2026-12-01", "store 2026-12-01"]],
        [38, ["digest 2026-12-02", "store 2026-12-02"]],
        [62, ["digest 2026-12-03", "store 2026-12-03"]],
      ],
      "two hours into the next day, when its last hour was written too",
    );
  });

  it("a record's links are those it has when it is read, one added since it changed among them", async () => {
    await sourceFor("Faults", "Fault", { fixed_at: "?datetime" });
    await registerTypes(b, [{ type: "Repair", attributes: { name: "string" }, node_key: "name", title_key: "name", index: ["name"] } as never], [["Repair", "FIXED", "Fault"]]);
    b.schemas.invalidate();
    await add("r1", "Repair", { name: "Rename a field" });
    at(20 * MIN);
    await add("f", "Fault", { name: "E_FIELD" });
    at(40 * MIN);
    await link("r1", "FIXED", "f");
    at(HOUR);
    const [fault] = (await read()).read.find((t) => t.node_type === "Fault")!.records;
    assert.deepEqual([fault!.at, fault!.links.map((l) => [l.edge, l.out, l.title])], ["2026-12-01T12:20Z", [["FIXED", false, "Rename a field"]]]);
  });

  it("the first dream reads the last days only", async () => {
    mock.timers.setTime(T0 - 20 * DAY);
    await job("old", "Long ago");
    at(0);
    await job("j1", "This week");
    at(30 * MIN);
    assert.deepEqual(shape(await read({ days: 14 })), [["Finished Work", "StrutJob", ["This week"]]]);
    assert.deepEqual(shape(await read({ days: 30 })), [["Finished Work", "StrutJob", ["Long ago", "This week"]]]);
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
    assert.deepEqual(shape(r), [["Days", "DayOfUse", ["digest 2026-12-01", "store 2026-12-01"]]]);
    assert.equal(r.more, undefined, "what is left out is not left for later");
    assert.ok(r.text.includes(`ABOUT app "Store front" (ref ${refs["store"]})`), r.text);
    await done(r.mark);

    // However many there are, they hide no other: before it or after it.
    for (let i = 0; i < 30; i++) {
      at(HOUR + i * 1000);
      await add(`day-${i}`, "DayOfUse", { name: `dream ${i}`, runs: i });
      await link(`day-${i}`, "ABOUT", "dream");
      if (i === 4 || i === 28) {
        await add(`real-${i}`, "DayOfUse", { name: `digest ${i}`, runs: i });
        await link(`real-${i}`, "ABOUT", "digest");
      }
    }
    at(2 * HOUR);
    assert.deepEqual([await dream(), await dream()], [["digest 4", "digest 28"], []]);
  });

  it("what the dream itself proposed is not handed back to it; what others proposed is", async () => {
    const proposal = (id: string, workflow_name: string) => add(id, "StrutProposal", { proposal_id: id, step: "knowledge/edit-page", title: `By ${workflow_name}`, proposal_status: "rejected", workflow_name, run_id: "1", proposed_at: T0 / 1000 });
    await proposal("p1", "dream");
    await proposal("p2", "orchestrator");
    at(30 * MIN);
    assert.deepEqual(shape(await read()), [["Finished Work", "StrutProposal", ["By orchestrator"]]]);
  });

  it("only a page from git names types: one made here is passed over, and a package's takes none of strut's own", async () => {
    await sourceFor("Hearings", "Hearing", { outcome: "?string" });
    await job("j1", "First");
    await add("h1", "Hearing", { name: "Hearing 1" });
    await add("ada", "Person", { name: "Ada Park" });
    await add("run", "StrutRun", { run_id: "run-1", workflow_name: "job", run_status: "success", started_at: T0 / 1000, input_preview: "what a person said" });
    await pageNaming("A Watchlist", ["StrutRun", "Person", "Hearing"], "here");
    await pageNaming("Deliveries", ["StrutJob", "Hearing"]);
    at(30 * MIN);
    const lines: string[] = [];
    const log = mock.method(console, "log", (line: unknown) => void lines.push(String(line)));
    const r = await read();
    log.mock.restore();
    assert.deepEqual(shape(r), [["Finished Work", "StrutJob", ["First"]], ["Deliveries", "Hearing", ["Hearing 1"]]], "of two packages, the first by name");
    assert.ok(!r.sources.includes("A WATCHLIST") && !r.text.includes("Ada Park") && !r.text.includes("what a person said"));
    assert.deepEqual(lines.filter((l) => l.includes("[dream/changes]")).map((l) => l.includes('"A Watchlist"')), [true]);

    // A stamp that names a package counts where that package is installed.
    const sources = (home: (pkg: string) => Promise<PackageHome | undefined>) => ({ conceptSources: createConceptSources({ graph: b, dataDir: dir, own: SHIPPED_CONCEPTS, home }) });
    assert.deepEqual(shape(await read({}, ctxOf({}, sources(async () => undefined)))), [["Finished Work", "StrutJob", ["First"]]], "a made-up package names no type");
    assert.deepEqual(shape(await read({}, ctxOf({}, sources(async (pkg) => (pkg === "acme/things" ? { publisher: "acme" } : undefined))))), shape(r));

    // Nor can the dream make one that passes for git's.
    const stamp = { unique_source_id: "pkg/acme/things/Mine.md@1" };
    const cfg = addPage.input.parse({ source_ref_id: refs["Dream"], edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Mine", docs: "x", types: ["Person"], ...stamp } });
    for (const out of [await addPage.run(cfg, ctxOf()), await addPage.answerGated!(cfg, ctxOf())] as Array<Record<string, any>>) assert.deepEqual([out["status"], /unique_source_id says which file in git/.test(out["note"])], ["refused", true]);
    for (const change of [{ node_data: stamp }, { edits: [{ property: "unique_source_id", old: "a", new: "b" }] }, { properties_to_be_deleted: ["unique_source_id"] }]) {
      const edit = editPage.input.parse({ ref_id: refs["A Watchlist"], ...change });
      for (const out of [await editPage.run(edit, ctxOf()), await editPage.answerGated!(edit, ctxOf())] as Array<Record<string, any>>) assert.equal(out["status"], "refused", JSON.stringify(out));
    }
  });

  it("the tree it tends is the root strut seeded, never a person's own Concept of that name", async () => {
    const files = { conceptFiles: conceptFiles(hostConcepts({ organization: true }).sets) };
    const root = (cfg: Record<string, unknown> = {}) => rootStep.run(rootStep.input.parse(cfg), ctxOf({}, files));
    assert.deepEqual(await root(), { name: "Organization" });
    await tb.clear(b);
    await add("Organization", "Concept", { name: "Organization", docs: "How our company is run." });
    await seedConcepts(b, hostConcepts({ organization: true }).sets);
    await assert.rejects(root(), /there is no tree to tend/);
    assert.deepEqual(await root({ root: "Organization" }), { name: "Organization" }, "given it, a dream tends it");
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

  it("counts the turns that used each Concept, picked or opened, off the runs' logs, whatever came of the pick: no trial, no other branch", async () => {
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
    const window = { since: new Date(T0).toISOString(), until: new Date(T0 + 40 * MIN).toISOString() };
    const used = await knowledge.used(window);
    assert.deepEqual([used.turns, used.cut], [4, undefined]);
    assert.deepEqual([used.concepts["Refunds"], used.concepts["Shipping"]], [2, 2], "the turn whose pick failed opened Shipping");
    assert.equal(used.concepts["store"], undefined, "Concepts alone");

    const tree = (await knowledge.tree("Organization"))!;
    assert.deepEqual(
      tree.map((c) => [c.name, c.parents]).sort(),
      [["Goals", ["Organization"]], ["Organization", []], ["Recent Events", ["Organization"]], ["Refunds", ["Goals"]], ["Shipping", ["Goals"]]],
    );
    assert.equal(await knowledge.tree("Nowhere"), null);

    // More turns than one read looks through: the newest, and it says so.
    for (let i = 0; i < USED_TURNS_SCAN; i++) turn(10 * MIN + i, ["Refunds"]);
    const many = await knowledge.used(window);
    assert.deepEqual([many.turns, many.cut, many.concepts["Refunds"]], [USED_TURNS_SCAN + 1, true, USED_TURNS_SCAN + 1], "those, and the job's one");
  });

  it("hands over how the tree was used once a day, beside something to learn from: what turns used, and nothing of what none did", async () => {
    await page("Refunds", "Goals", -60 * DAY);
    await page("Quiet", "Goals", -50 * DAY);
    at(0);
    turn(-3 * DAY, ["Refunds"], ["Goals"]);
    turn(-2 * DAY, ["Refunds"]);

    // Nothing to learn from: use alone calls no model.
    assert.equal((await read()).use, undefined);
    const first = await read({ turns: 1 });
    assert.deepEqual(first.use, {
      turns: 2,
      since: new Date(T0 - 14 * DAY).toISOString(),
      used: [
        { name: "Refunds", ref_id: refs["Refunds"], turns: 2, parents: ["Goals"] },
        { name: "Goals", ref_id: refs["Goals"], turns: 1, parents: ["Organization"] },
      ],
    });
    assert.equal(first.text, `HOW THIS TREE WAS USED. 2 turns since 2026-11-17, and in how many of them each Concept was picked or opened:\n- "Refunds" (ref ${refs["Refunds"]}, under "Goals"): 2\n- "Goals" (ref ${refs["Goals"]}, under "Organization"): 1`);
    await done(first.mark);

    at(2 * HOUR);
    turn(HOUR, ["Refunds"]);
    assert.equal((await read({ turns: 1 })).use, undefined, "said today already");
    at(DAY);
    const second = await read({ turns: 1 });
    assert.deepEqual([second.use!.turns, second.use!.used.map((u) => u.name)], [1, ["Refunds"]], "only the turns since");
    await done(second.mark);

    // However long nothing used one, it is not named.
    at(60 * DAY);
    turn(59 * DAY, ["Refunds"]);
    const later = await read({ turns: 1 });
    assert.ok(!later.text.includes("Quiet") && !/no turn|unused/i.test(later.text), later.text);
  });

  // ── what it writes with ─────────────────────────────────────────────────

  const aboutOf = async (name: string) =>
    (await b.reader.neighbors(refs[name]!, { edge_types: ["ABOUT"] })).edges.filter((e) => e.source === refs[name]).map((e) => e.target).sort();

  /** The run `ctxOf` is on was handed `r`, as its log keeps it. */
  const ended = (stepType: string, output: unknown) => ({ ts: "t", runId: "r", path: stepType, type: "step.end", stepType, output }) as unknown as RunEvent;
  const handed = (r: Changes, root = "Organization") => store.events.set("dream/r", [ended("dream/root", { name: root }), ended("dream/changes", r)]);

  it("`about` links a page to the records it is about, on the two page steps: only with the write, and never moving the record", async () => {
    await job("j1", "First");
    await job("j2", "Second");
    at(30 * MIN);
    handed(await read());
    const add1 = (await addPage.run(
      addPage.input.parse({ source_ref_id: refs["Recent Events"], edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "The price field was renamed", description: "Ask the store first", docs: "It broke the store." }, about: [refs["j1"], "nope"] }),
      ctxOf({ actor: "dream" }),
    )) as Record<string, any>;
    assert.equal(add1["status"], "Success", JSON.stringify(add1));
    assert.deepEqual(add1["about"], [refs["j1"]]);
    assert.equal(add1["about_failed"], "Not linked: nope (no such record). The Concept itself was written.");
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

  /** A tree beside the dream's own, with a page of its own and one that is listed in both. */
  async function elsewhere() {
    await add("Cooking", "Concept", { name: "Cooking", docs: "A tree of somebody's." });
    await page("Bread", "Cooking");
    await page("Shared", "Goals");
    await link("Cooking", "PARENT_OF", "Shared");
  }

  it("the dream deletes a page of its own tree, however deep, and nothing else; a page of that name added again is the one it was", async () => {
    await job("j1", "First");
    await page("Sell online", "Goals");
    await page("Checkout", "Sell online");
    await link("Checkout", "ABOUT", "j1");
    await elsewhere();
    await add("pkg", "Concept", { name: "Refund rules", docs: "x", unique_source_id: "pkg/acme/gone/Refund rules.md@1" });
    await link("Goals", "PARENT_OF", "pkg");
    handed(await read());
    const drop = async (ref: string, ctx = ctxOf()) => {
      const cfg = deletePage.input.parse({ ref_id: ref, reason: "checkout is one page now" });
      const gated = (await deletePage.answerGated!(cfg, ctx)) as Record<string, any> | undefined;
      const out = (await deletePage.run(cfg, ctx)) as Record<string, any>;
      if (out["status"] === "refused") assert.deepEqual(gated, out, "a reviewed tree refuses it before anyone is asked");
      return out;
    };
    const live = async () => (await b.query(`MATCH ${b.dialect.node("c", "Concept")} WHERE ${b.dialect.live("c")} RETURN c.name AS name`, {})).map((r) => r["name"]).sort();
    const all = await live();
    for (const [ref, why] of [
      [refs["j1"]!, /First is a StrutJob, not a Concept/],
      ["nope", /no Concept has the ref_id nope/],
      [refs["Organization"]!, /the text of Organization comes from git/],
      [refs["Goals"]!, /the text of Goals comes from git/],
      [refs["Recent Events"]!, /comes from git/],
      [refs["Job"]!, /comes from git/],
      [refs["Dream"]!, /comes from git/],
      [refs["pkg"]!, /the text of Refund rules comes from git/],
      [refs["Bread"]!, /Bread is not in the tree you tend, the Concepts under Organization/],
      [refs["Cooking"]!, /Cooking is not in the tree you tend/],
      [refs["Shared"]!, /Shared is also listed under a Concept outside the tree you tend/],
      [refs["Sell online"]!, /Sell online has Concepts under it/],
    ] as const) {
      const out = await drop(ref);
      assert.deepEqual([out["status"], out["note"].startsWith("Nothing deleted: ")], ["refused", true], JSON.stringify([ref, out]));
      assert.match(out["note"], why);
    }
    // Its root is whatever its own run says, and nobody else has one.
    handed(await read(), "Cooking");
    assert.match((await drop(refs["Cooking"]!))["note"], /Cooking is the root of the tree you tend/, "a root somebody made, given to a dream");
    assert.match((await drop(refs["Checkout"]!))["note"], /not in the tree you tend, the Concepts under Cooking/);
    handed(await read(), "No such");
    assert.match((await drop(refs["Checkout"]!))["note"], /not in the tree you tend/);
    assert.match((await drop(refs["Checkout"]!, ctxOf({ runId: "c", workflow: "orchestrator" })))["note"], /only a dream deletes a Concept here/);
    assert.deepEqual(await live(), all, "nothing went");

    handed(await read());
    const gone = await drop(refs["Checkout"]!);
    assert.deepEqual([gone["status"], gone["name"]], ["Success", "Checkout"], JSON.stringify(gone));
    assert.deepEqual(await live(), all.filter((n) => n !== "Checkout"));
    assert.deepEqual([await knowledge.page("Checkout"), (await knowledge.tree("Sell online"))!.map((c) => c.name)], [null, ["Sell online"]]);
    assert.deepEqual((await b.reader.neighbors(refs["j1"]!, { edge_types: ["ABOUT"] })).edges, [], "and no read of the job comes to it");

    // A person asks for it back: by its name alone, on either engine.
    const back = (await addPage.run(addPage.input.parse({ source_ref_id: refs["Sell online"], edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Checkout" } }), ctxOf({ runId: "c", workflow: "orchestrator" }))) as Record<string, any>;
    assert.equal(back["target_ref_id"], refs["Checkout"], JSON.stringify(back));
    const again = (await b.reader.getNode(refs["Checkout"]!))!.properties;
    assert.deepEqual([again["docs"], again["description"], await aboutOf("Checkout")], ["Checkout.", "about Checkout", [refs["j1"]]]);
    assert.deepEqual((await knowledge.tree("Sell online"))!.map((c) => c.name), ["Sell online", "Checkout"]);
  });

  it("a page shows the work it links to over time, by each record's own date: how many, of which kinds, and in how many separate weeks", async () => {
    const day = (d: number, h = 12) => Date.UTC(2026, 11, d, h) / 1000;
    // Tuesday 1 Dec and the Sunday after are one week; Monday 7 Dec starts the next; Monday 21 Dec a third.
    await job("j1", "First", { started_at: day(1) });
    await job("j2", "Second", { started_at: day(6, 23) });
    await job("j3", "Third", { started_at: day(7, 1) });
    await job("j4", "Fourth", { started_at: day(21) });
    at(8 * DAY); // an artifact is dated by when it was made: Wednesday 9 Dec, the second week
    await add("a1", "StrutArtifact", { job_id: "j3", artifact_id: "pr", kind: "pull_request", title: "The pull request" });
    await page("Sell online", "Goals", 23 * DAY);
    await page("Checkout", "Sell online", 23 * DAY);
    // Linked all at once, on the 24th: a burst of links says nothing of when the work was done.
    for (const r of ["j1", "j2", "j3", "j4", "a1"]) await link("Sell online", "ABOUT", r);
    await link("Checkout", "ABOUT", "j4");

    const sell = (await knowledge.page("Sell online"))!;
    assert.deepEqual(sell.work, { records: 5, kinds: { StrutJob: 4, StrutArtifact: 1 }, first: "2026-12-01", last: "2026-12-21", weeks: 3 });
    assert.deepEqual(sell.children.map((c) => [c.name, c.work]), [["Checkout", { records: 1, kinds: { StrutJob: 1 }, first: "2026-12-21", last: "2026-12-21", weeks: 1 }]]);
    const goals = (await knowledge.page("Goals"))!;
    assert.equal(goals.work, undefined, "a page that links nothing has none");
    assert.equal(goals.children.find((c) => c.name === "Sell online")!.work!.weeks, 3, "and each page it lists shows its own");
    const text = renderKnowledgePage(sell);
    assert.match(text, /\nwork: Linked to 5 records \(4 jobs, 1 artifact\) in 3 separate weeks, 1 Dec – 21 Dec\.\n/);
    assert.match(text, /\n {2}- Checkout — about Checkout · Linked to 1 record \(1 job\) in 1 week, 21 Dec\.\n/);
    assert.doesNotMatch(renderKnowledgePage(goals), /\nwork:/);

    // A record deleted since is no work of the page's.
    await b.nodes.deleteNode(refs["j4"]!);
    assert.deepEqual((await knowledge.page("Sell online"))!.work, { records: 4, kinds: { StrutJob: 3, StrutArtifact: 1 }, first: "2026-12-01", last: "2026-12-09", weeks: 2 });
  });

  it("the dream MOVES a page of its own tree, with what is under it, its links kept: never a page from git, a root, under itself, or out of its tree", async () => {
    await job("j1", "First");
    await page("Sell online", "Goals");
    await page("Payments", "Goals");
    await page("Checkout", "Sell online");
    await page("Card fees", "Checkout");
    await page("Refunds", "Sell online");
    await link("Payments", "PARENT_OF", "Refunds");
    await link("Checkout", "ABOUT", "j1");
    await elsewhere();
    handed(await read());
    const move = async (target: string, from: string, to: string, ctx = ctxOf()) => {
      const cfg = addPage.input.parse({ source_ref_id: refs[to] ?? to, edge_type: "PARENT_OF", target_ref_id: refs[target] ?? target, from: refs[from] ?? from });
      const gated = (await addPage.answerGated!(cfg, ctx)) as Record<string, any> | undefined;
      const out = (await addPage.run(cfg, ctx)) as Record<string, any>;
      if (out["status"] === "refused") assert.deepEqual(gated, out, "a reviewed tree refuses it before anyone is asked");
      else assert.equal(gated, undefined, "and proposes one it may make");
      return out;
    };
    const under = async (name: string) => (await knowledge.tree(name))!.map((c) => c.name).sort();
    const parents = async (name: string) => (await knowledge.page(name))!.parents;

    // A page made here moves, and everything under it moves with it; what it is about stays with it.
    const card = await addPage.describe!(addPage.input.parse({ source_ref_id: refs["Payments"], edge_type: "PARENT_OF", target_ref_id: refs["Checkout"], from: refs["Sell online"] }) as never, ctxOf());
    assert.equal(card!.title, "Move Checkout under Payments");
    const moved = await move("Checkout", "Sell online", "Payments");
    assert.deepEqual([moved["status"], moved["from_ref_id"], moved["to_ref_id"]], ["Success", refs["Sell online"], refs["Payments"]], JSON.stringify(moved));
    assert.deepEqual([await under("Sell online"), await under("Payments"), await parents("Checkout")], [["Refunds", "Sell online"], ["Card fees", "Checkout", "Payments", "Refunds"], ["Payments"]]);
    assert.deepEqual(await aboutOf("Checkout"), [refs["j1"]]);

    // Where the new parent lists it already, only the old listing goes: also a parent outside the tree, the one place a dream's move leaves it.
    assert.equal((await move("Refunds", "Sell online", "Payments"))["status"], "Success");
    assert.deepEqual(await parents("Refunds"), ["Payments"]);
    assert.equal((await move("Shared", "Goals", "Cooking"))["status"], "Success");
    assert.deepEqual(await parents("Shared"), ["Cooking"]);

    const before = await under("Organization");
    for (const [target, from, to, why] of [
      ["Goals", "Organization", "Payments", /the text of Goals comes from git/],
      ["Organization", "Goals", "Payments", /comes from git/],
      ["Checkout", "Payments", "Card fees", /Card fees is under Checkout: a Concept is never moved under itself/],
      ["Checkout", "Payments", "Checkout", /Checkout is never moved under itself/],
      ["Checkout", "Sell online", "Goals", /Checkout is not listed under Sell online/],
      ["Bread", "Cooking", "Goals", /Bread is not in the tree you tend, the Concepts under Organization/],
      ["Checkout", "Payments", "Cooking", /Cooking is not in the tree you tend, the Concepts under Organization/],
      ["Cooking", "Goals", "Payments", /Cooking is a root: it is listed under no Concept/],
    ] as const) {
      const out = await move(target, from, to);
      assert.deepEqual([out["status"], /^Nothing (moved|written): /.test(out["note"])], ["refused", true], JSON.stringify([target, out]));
      assert.match(out["note"], why);
    }
    const shape = (await addPage.run(addPage.input.parse({ source_ref_id: refs["Payments"], edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "New" }, from: refs["Goals"] }), ctxOf())) as Record<string, any>;
    assert.match(shape["note"], /^Nothing moved: `from` moves an existing Concept/);
    // A dream given another root tends that tree alone.
    handed(await read(), "Cooking");
    assert.match((await move("Checkout", "Payments", "Sell online"))["note"], /Checkout is not in the tree you tend, the Concepts under Cooking/);
    assert.deepEqual(await under("Organization"), before, "nothing moved");

    // Anyone else's move (an accepted card) is not held to a tree; the rest holds.
    const orchestrator = ctxOf({ runId: "c", workflow: "orchestrator" });
    assert.match((await move("Cooking", "Goals", "Payments", orchestrator))["note"], /Cooking is a root/);
    assert.match((await move("Goals", "Organization", "Payments", orchestrator))["note"], /comes from git/);
    assert.equal((await move("Bread", "Cooking", "Payments", orchestrator))["status"], "Success");
    assert.deepEqual(await parents("Bread"), ["Payments"]);
  });

  it("on a branch, a page whose name on main comes from git is not the dream's to delete either", async () => {
    await page("Sell online", "Goals");
    handed(await read());
    const seen: string[][] = [];
    const conceptSources = { fromGit: async (names: string[]) => (seen.push(names), new Map(names.map((n) => [n, { set: "strut/", file: `${n}.md` }]))), fromGitByRef: async () => null };
    const out = (await deletePage.run(deletePage.input.parse({ ref_id: refs["Sell online"] }), ctxOf({ branch: "try" }, { conceptSources }))) as Record<string, any>;
    assert.deepEqual([out["status"], seen], ["refused", [["Sell online"]]]);
    assert.match(out["note"], /comes from git \(strut\/Sell online\.md\)/);
  });

  it("the dream takes a page's text away only where it may delete the page, and changes no record", async () => {
    await add("ada", "Person", { name: "Ada Park" });
    await job("j1", "First", { summary: "As it was" });
    await page("Sell online", "Goals");
    await elsewhere();
    at(30 * MIN);
    handed(await read());
    const both = async (cfg: Record<string, unknown>, ctx = ctxOf()) => {
      const edit = editPage.input.parse(cfg);
      return [await editPage.answerGated!(edit, ctx), await editPage.run(edit, ctx)] as Array<any>;
    };
    const props = async (key: string) => (await b.reader.getNode(refs[key]!))!.properties;
    for (const key of ["Bread", "Cooking", "Shared"]) for (const cfg of [
      { properties_to_be_deleted: ["docs", "description"] },
      { properties_to_be_deleted: ["description"] },
      { edits: [{ old: String((await props(key))["docs"]), new: " " }] },
      { node_data: { docs: null } },
      { node_data: { docs: "" }, about: [refs["j1"]] },
    ]) {
      const had = await props(key);
      const lost = Object.keys(cfg.node_data ?? {}).includes("docs") || cfg.edits || had["description"];
      if (!lost) continue; // a page with no description loses none
      for (const out of await both({ ref_id: refs[key], ...cfg })) assert.deepEqual([out.status, /would leave .* with no .*, and .* (is not in|is also listed under a Concept outside) the tree you tend/.test(out.note)], ["refused", true], JSON.stringify([key, cfg, out]));
      assert.deepEqual([(await props(key))["docs"], (await props(key))["description"], await aboutOf(key)], [had["docs"], had["description"], []]);
    }

    for (const [key, cfg] of [
      ["j1", { node_data: { title: "Mine" }, properties_to_be_deleted: ["summary"] }],
      ["ada", { node_data: { name: "Someone else" } }],
      ["ada", { edits: [{ property: "name", old: "Ada", new: "Eva" }] }],
    ] as const) {
      for (const out of await both({ ref_id: refs[key], ...cfg })) assert.match(typeof out === "string" ? out : JSON.stringify(out), /is not a Concept/);
    }
    assert.deepEqual([(await props("j1"))["title"], (await props("j1"))["summary"], (await props("ada"))["name"]], ["First", "As it was", "Ada Park"]);

    // A line may go anywhere, all of it in its own tree, and a card the assistant puts to a person may take any.
    const [, less] = await both({ ref_id: refs["Bread"], edits: [{ old: "Bread.", new: "Flour." }] });
    assert.equal(less.status, "Success", JSON.stringify(less));
    for (const [key, ctx] of [["Sell online", ctxOf()], ["Bread", ctxOf({ runId: "c", workflow: "orchestrator" })]] as const) {
      const [gated, cleared] = await both({ ref_id: refs[key], properties_to_be_deleted: ["docs"] }, ctx);
      assert.deepEqual([gated, cleared.status, (await props(key))["docs"] ?? null], [undefined, "Success", null], key);
    }
  });

  it("`about` takes only what the dream was handed in this pass, or the page links to already; never a record of another namespace", async () => {
    await add("ada", "Person", { name: "Ada Park" });
    await job("j1", "First");
    await link("ada", "STARTED", "j1");
    await job("old", "Read long ago");
    await page("Sell online", "Goals");
    await link("Sell online", "ABOUT", "old");
    at(30 * MIN);
    const r = await read();
    handed({ ...r, read: r.read.map((t) => ({ ...t, records: t.records.filter((x) => x.title === "First") })) });
    await job("later", "Not handed over");
    const edit = (about: string[], ctx = ctxOf()) => editPage.run(editPage.input.parse({ ref_id: refs["Sell online"], about }), ctx) as Promise<Record<string, any>>;
    const some = await edit([refs["j1"]!, refs["ada"]!, refs["later"]!, refs["old"]!]);
    assert.deepEqual(some["about"], [refs["j1"], refs["ada"], refs["old"]], "a record, what it links to, and what the page had");
    assert.match(some["about_failed"], new RegExp(`^Not linked: ${refs["later"]} \\(`));

    // Where a person reviews the tree, such a call is refused before anyone is asked.
    const gated = (about: string[]) => editPage.answerGated!(editPage.input.parse({ ref_id: refs["Sell online"], about }), ctxOf()) as Promise<Record<string, any> | undefined>;
    assert.equal(await gated([refs["j1"]!]), undefined);
    const no = await gated([refs["j1"]!, refs["later"]!]);
    assert.deepEqual([no!["status"], no!["note"].includes(refs["later"]!), no!["note"].includes(refs["j1"]!)], ["refused", true, false]);
    // Accepted, it is held to what the run that asked was handed.
    const applied = await edit([refs["j1"]!, refs["later"]!], ctxOf({ runId: "p", workflow: "x", proposal: { id: "p", by: { workflow: "dream", runId: "r" } } }));
    assert.deepEqual([applied["about"], /Not linked/.test(applied["about_failed"])], [[refs["j1"]], true]);

    // A run that is no dream (the assistant's proposal, which a person reads first) was handed nothing: the namespace is what holds it.
    const [other] = await b.nodes.writeMany([{ type: "StrutJob", data: { job_id: "x", title: "Elsewhere", started_at: 1 } }], "create", { namespace: "elsewhere" });
    const chat = await edit([refs["j1"]!, other!.ref_id], ctxOf({ runId: "c", workflow: "orchestrator" }));
    assert.deepEqual([chat["about"], chat["about_failed"]], [[refs["j1"]], `Not linked: ${other!.ref_id} (it is kept in another namespace). The Concept itself was written.`]);
  });

  it("job/pr-checks keeps on the artifact's node how its pull request ended, for that pull request alone", async () => {
    const [one, two] = ["https://github.com/acme/app/pull/7", "https://github.com/acme/app/pull/8"];
    const artifact = { job_id: "j/1", artifact_id: "pr", kind: "pull_request", title: "Group invoices", url: `${one}/files` };
    await add("a1", "StrutArtifact", artifact);
    let states: PrState[] = [{ job: "j/1", artifact: "pr", url: one, state: "merged" }, { job: "j/1", artifact: "never-projected", url: one, state: "closed" }];
    const cap: PrChecksCapability = { check: async () => ({ jobs: 1, sent: 0, states }) };
    const check = () => prChecks.run(prChecks.input.parse({}), ctxOf({}, { prChecks: cap }));
    at(30 * MIN);
    assert.deepEqual(await check(), { jobs: 1, sent: 0 }, "the pass's own answer, as before");
    const node = () => b.reader.getNode(refs["a1"]!);
    const state = async () => (await node())!.properties["pr_state"] ?? null;
    assert.equal(await state(), "merged");
    const changed = Number((await node())!.properties["updated_at"]);
    at(60 * MIN);
    await check();
    assert.equal(Number((await node())!.properties["updated_at"]), changed, "said once: a later pass changes nothing");
    await add("a1", "StrutArtifact", { ...artifact, summary: "Again" });
    assert.equal(await state(), "merged");

    // Opened again: it has not ended.
    states = [{ job: "j/1", artifact: "pr", url: one, state: "open" }];
    await check();
    assert.equal(await state(), null);
    // Read while the job delivered another one in its place: that one's state is not known yet.
    await add("a1", "StrutArtifact", { ...artifact, url: two });
    states = [{ job: "j/1", artifact: "pr", url: one, state: "closed" }];
    await check();
    assert.equal(await state(), null);
  });

  it("in a replay of a past job nothing of the dream runs: each of its steps is refused, no mark moves and no write changes the tree", async () => {
    // A dream that finished: its marks are a file, which nothing that holds the graph's writes knows of.
    await add("note", "Concept", { name: "Tone", description: "How we sound", docs: "Warm." });
    await link("Organization", "PARENT_OF", "note");
    await dream();
    const marks = () => readFile(join(dir, "dream", "organization.json"), "utf-8");
    const before = await marks();
    at(HOUR);
    const trial = { case: "c", claims: [], cut: new Date(T0 + HOUR).toISOString() };
    const registry = await createRegistry([]);
    const steps: Array<[string, Record<string, unknown>]> = [
      ["dream/root", {}],
      ["dream/turns", { tree: "Organization" }],
      ["dream/changes", { tree: "Organization" }],
      ["dream/done", { tree: "Organization", cursor: { "c-1": 99 }, since: new Date(T0 + HOUR).toISOString() }],
      ["knowledge/delete-page", { ref_id: refs["note"], reason: "It holds no more." }],
      ["knowledge/edit-page", { ref_id: refs["note"], node_data: { description: "How we speak" }, rationale: "Clearer." }],
      ["knowledge/add-page", { source_ref_id: refs["Organization"], edge_type: "PARENT_OF", target_type: "Concept", target_data: { name: "Length", description: "How long", docs: "Short." }, rationale: "New." }],
      ["knowledge/add-claim", { concept: "Tone", text: "Replies are warm" }],
    ];
    for (const [type, config] of steps) {
      const parsed = registry[type]!.input.safeParse(config);
      assert.ok(parsed.success, `${type}: ${JSON.stringify(parsed.error?.issues)}`);
      const flow = { name: "dream", input: z.any(), steps: [{ id: "s", type, config }] } as unknown as Flow;
      const r = await runWorkflow(flow, {}, registry as never, { services: ctxOf({}, { conversations: { changed: async () => [] } }).services as never, store: new MemoryRunStore(), trial } as never);
      assert.match(r.status === "error" ? r.error!.message : JSON.stringify(r.output), /refused/, `${type}: ${JSON.stringify(r).slice(0, 600)}`);
    }
    assert.equal(await marks(), before, "the live dream's marks are where they were");
    const note = (await b.reader.getNode(refs["note"]!))!;
    assert.deepEqual([note.properties["description"], (await b.query(`MATCH ${b.dialect.node("n", "Concept")} WHERE n.name = 'Length' RETURN n.ref_id AS r`)).length], ["How we sound", 0]);
  });

  it("a job that delivers another pull request under the same id leaves nothing of how the last one ended", async () => {
    const delivered = (url: string, more: Record<string, unknown> = {}) => ({ job: "j-1", title: "Invoices", runs: [{ runId: "r", at: new Date(T0).toISOString() }], artifacts: [{ id: "pr", kind: "pull_request", title: "Group invoices", url, runId: "r", ...more }] }) as unknown as JobView;
    let view = delivered("https://github.com/acme/app/pull/7");
    const project = () => ensureJobNode(b, { get: async () => view } as never, "j-1");
    await project();
    const at1 = async () => (await b.query(`MATCH ${b.dialect.node("a", "StrutArtifact")} RETURN a.ref_id AS ref, a.pr_state AS state, a.url AS url`))[0]!;
    await b.nodes.update(String((await at1())["ref"]), { set: { pr_state: "closed" } });
    view = delivered("https://github.com/acme/app/pull/7", { summary: "Told again" });
    await project();
    assert.equal((await at1())["state"], "closed", "the same pull request, delivered again");
    view = delivered("https://github.com/acme/app/pull/9");
    await project();
    assert.deepEqual([(await at1())["state"] ?? null, (await at1())["url"]], [null, "https://github.com/acme/app/pull/9"]);
  });
});
