/**
 * The dream's parts that need no graph: the turns it is handed (with the
 * report of a job that ended kept as context, and the pages each run
 * opened), its marks, the run a judge is shown, and which pages a run's log
 * says it opened. The dream itself runs end to end in
 * `src/graph/dream.test.ts`.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conceptFiles, hostConcepts, MEMORY_ROOTS } from "./concept-seed.js";
import type { RunEvent, RunSummary } from "./core.js";
import type { ConversationEntry, ConversationTurn, ConversationView } from "./conversations.js";
import { conceptsUsedIn, cycleOf } from "./knowledge.js";
import contextRun from "./steps/lib/context/run.js";
import { readState, type LeftTurns } from "./steps/lib/dream/_state.js";
import done from "./steps/lib/dream/done.js";
import dreamRoot from "./steps/lib/dream/root.js";
import turns, { renderTurns, type DreamTurn } from "./steps/lib/dream/turns.js";
import { conceptsOpenedIn } from "./verify.js";

const NOW = Date.now();
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const turn = (n: number, over: Partial<ConversationTurn> = {}): ConversationTurn => ({
  turn: n,
  runId: `17${n}`,
  workflow: "orchestrator",
  at: at(100 - n),
  status: "success",
  prompt: `message ${n}`,
  text: `reply ${n}`,
  proposals: [],
  jobs: [],
  ...over,
});

describe("dream/turns", () => {
  let dir = "";
  let convs: Record<string, ConversationTurn[]>;
  /** When each conversation's record was last written, past its last turn's launch (a turn's end). */
  let touched: Record<string, string>;
  /** The `since` each read asked the conversations for, and each conversation it opened. */
  let asked: Array<string | undefined>;
  let opened: string[];
  let root: boolean;
  const updatedAt = (id: string) => [convs[id]!.at(-1)!.at, touched[id] ?? ""].sort().at(-1)!;
  const services = () => ({
    dataDir: dir,
    conversations: {
      changed: async (since?: string): Promise<ConversationEntry[]> => {
        asked.push(since);
        return Object.entries(convs)
          .map(([id, ts]) => ({ id, title: id, createdAt: ts[0]!.at, updatedAt: updatedAt(id), turns: ts.length }))
          .filter((c) => !since || c.updatedAt >= since);
      },
      // Newest first, a page at a time, as the index gives them.
      get: async (q: { session: string; limit?: number; before?: number }): Promise<ConversationView | null> => {
        const all = convs[q.session];
        if (!all) return null;
        opened.push(q.session);
        const end = Math.min(all.length, q.before ?? all.length);
        const start = Math.max(0, end - (q.limit ?? 100));
        return { turns: all.slice(start, end).reverse(), ...(start > 0 ? { next: start } : {}) } as ConversationView;
      },
    },
    knowledge: {
      page: async () => (root ? { name: "Personal" } : null),
      // The pages a run opened, off its log: the job's run opened Planning, a run from before versions says nothing.
      opened: async (workflow: string, run: string) => (run === "171" ? null : workflow === "job" ? ["Job", "Planning"] : ["Personal"]),
    },
  });
  /** A step's context: on main, or on a Concept branch made at `made`. */
  const ctxOn = (branch?: string, made = "2026-11-14T00:00:00.000Z") =>
    ({ services: { ...services(), branches: { get: async (n: string) => (n === branch ? { createdAt: made } : null) } }, ...(branch ? { branch } : {}) }) as never;
  type Read = { count: number; turns: DreamTurn[]; cursor: Record<string, number>; since: string; left: Record<string, LeftTurns>; more?: true; text: string };
  const read = async (cfg: Record<string, unknown> = {}, ctx: never = ctxOn()) => (await turns.run(turns.input.parse(cfg), ctx)) as Read;
  /** dream/done with what dream/turns gave (a cursor alone: the mark of an older dream, or a hand-made one). */
  const mark = (r: Pick<Read, "cursor"> & Partial<Pick<Read, "since" | "left">>, ctx: never = ctxOn()) =>
    done.run(done.input.parse({ cursor: r.cursor, ...(r.since ? { since: r.since } : {}), ...(r.left ? { left: r.left } : {}) }), ctx);
  const said = (r: Read) => r.turns.map((t) => [t.session, t.turn]);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-dream-turns-"));
    root = true;
    touched = {};
    asked = [];
    opened = [];
    convs = {
      "c-1": [
        turn(0, { prompt: "write me a plan for the launch", by: "evan" }),
        // A wake: strut's own turn after the job ended. No person spoke, and it is what the next turn corrects.
        turn(1, { prompt: undefined, wake: { job: "j-1", runId: "900" }, delivered: [{ job: "j-1", runId: "900", workflow: "job", artifacts: [] }], text: "The plan is ready." }),
        turn(2, { prompt: "  no, a plan needs a rollout section  ", by: "evan" }),
        turn(3, { status: "running", prompt: "still going" }),
      ],
    };
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("hands over the turns no dream has read, in the order they were said: each with its run and the pages it opened, a job's report kept as context, a turn in flight left for later", async () => {
    const r = await read();
    assert.equal(r.count, 3);
    assert.deepEqual(
      r.turns.map((t) => [t.turn, t.workflow, t.run, t.said, t.reply, t.opened, t.said_by, t.jobs]),
      [
        [0, "orchestrator", "170", "write me a plan for the launch", "reply 0", ["Personal"], "evan", undefined],
        [1, "orchestrator", "171", undefined, "The plan is ready.", null, undefined, [{ job: "j-1", workflow: "job", run: "900", opened: ["Job", "Planning"] }]],
        [2, "orchestrator", "172", "no, a plan needs a rollout section", "reply 2", ["Personal"], "evan", undefined],
      ],
    );
    assert.deepEqual(r.cursor, { "c-1": 2 }, "the turn in flight, and what follows it, wait");
    assert.equal(r.more, undefined);
    assert.equal(
      r.text,
      [
        `[session c-1 · turn 0 · ${at(100)} · success · run orchestrator 170 · said by evan]\nOPENED: Personal\nPERSON: write me a plan for the launch\nASSISTANT: reply 0`,
        `[session c-1 · turn 1 · ${at(99)} · success · run orchestrator 171 · after a job ended]\nOPENED: not known\nJOB j-1 (run job 900) OPENED: Job, Planning\nASSISTANT: The plan is ready.`,
        `[session c-1 · turn 2 · ${at(98)} · success · run orchestrator 172 · said by evan]\nOPENED: Personal\nPERSON: no, a plan needs a rollout section\nASSISTANT: reply 2`,
      ].join("\n\n"),
    );
    assert.equal(renderTurns([{ session: "s", turn: 0, at: "t", status: "success", workflow: "w", run: "1", opened: [], said: "hi", reply: "" }]), "[session s · turn 0 · t · success · run w 1]\nOPENED: no Concept\nPERSON: hi\nASSISTANT: (no reply)");
  });

  it("marks only move when dream/done is called, and only forward: a dream that failed reads the same turns again", async () => {
    const first = await read();
    assert.equal((await read()).count, 3, "nothing marked yet");
    await mark(first);
    assert.deepEqual([(await read()).count, (await read()).cursor], [0, {}]);
    await mark({ cursor: { "c-1": 0 } });
    assert.equal((await read()).count, 0, "a mark never moves back");
    // The turn in flight ended, and the person said more: the next dream reads from there.
    convs["c-1"]![3]!.status = "success";
    convs["c-1"]!.push(turn(4, { prompt: "thanks", at: new Date().toISOString() }));
    const next = await read();
    assert.deepEqual([next.turns.map((t) => t.turn), next.cursor], [[3, 4], { "c-1": 4 }]);
    // Each tree keeps its own marks: another tree's dream reads the same conversations from the start.
    assert.equal((await read({ tree: "Job" })).count, 5);
  });

  it("asks only for the conversations written since the last dream read: `since` moves with the marks", async () => {
    const t0 = new Date().toISOString();
    const first = await read({ days: 14 });
    // The first dream: its window. Then where it began reading, since every turn was dealt with.
    assert.ok(Math.abs(Date.parse(asked[0]!) - (Date.now() - 14 * 86_400_000)) < 60_000, asked[0]);
    // Ten minutes early: a record stamped just before the read may reach its day log just after it.
    assert.ok(Math.abs(Date.parse(first.since) - (Date.parse(t0) - 10 * 60_000)) < 60_000, first.since);
    await mark(first);
    asked = [];
    await read();
    assert.deepEqual(asked, [first.since]);
    // The turn in flight ends: its record is written now, so the next dream finds it.
    convs["c-1"]![3]!.status = "success";
    touched["c-1"] = new Date().toISOString();
    assert.deepEqual((await read()).turns.map((t) => t.turn), [3]);
    // A dream cut by its limit takes the newest and moves every mark past the rest, which it
    // keeps as left: the next one asks for what was written since this one, and reads those.
    const later = (ms: number) => new Date(Date.parse(first.since) + ms).toISOString();
    convs["c-2"] = [turn(0, { at: later(1) }), turn(1, { at: later(2) }), turn(2, { at: later(3) })];
    touched["c-2"] = later(4);
    await new Promise((r) => setTimeout(r, 10));
    const capped = await read({ limit: 2 });
    assert.deepEqual([capped.more, capped.cursor, said(capped)], [true, { "c-1": 3, "c-2": 2 }, [["c-2", 1], ["c-2", 2]]]);
    assert.deepEqual(capped.left, { "c-1": { before: convs["c-1"]![3]!.at, turns: [[3, 3]] }, "c-2": { before: later(1), turns: [[0, 0]] } });
    assert.ok(capped.since > first.since, "from when this one began, not from the oldest turn left");
    await mark(capped);
    asked = [];
    assert.deepEqual(said(await read()), [["c-1", 3], ["c-2", 0]]);
    assert.deepEqual(asked, [capped.since]);
    // dream/done without one (an older dream's) keeps the last, and what was left.
    await mark({ cursor: {} });
    asked = [];
    assert.deepEqual(said(await read()), [["c-1", 3], ["c-2", 0]]);
    assert.deepEqual(asked, [capped.since]);
  });

  it("over its limit a dream reads the NEWEST turns, and the next ones what it left, newest first, after what is new: each turn once", async () => {
    // Two weeks of talk no dream has read: an old conversation, and one from today.
    const days = (n: number, minute = 0) => new Date(NOW - n * 86_400_000 + minute * 60_000).toISOString();
    convs = {
      old: Array.from({ length: 5 }, (_, n) => turn(n, { at: days(10, n) })),
      today: Array.from({ length: 4 }, (_, n) => turn(n, { at: days(0, n - 30) })),
    };
    const first = await read({ limit: 3 });
    assert.deepEqual(said(first), [["today", 1], ["today", 2], ["today", 3]], "how things stand now, in the order it was said");
    assert.deepEqual([first.cursor, first.more], [{ old: 4, today: 3 }, true], "every mark is past all of it");
    assert.deepEqual(first.left, { old: { before: days(10, 4), turns: [[0, 4]] }, today: { before: days(0, -30), turns: [[0, 0]] } });
    await mark(first);

    // Something is said before the next dream: that first, then the newest of what was left.
    convs["today"]!.push(turn(4, { at: new Date().toISOString() }));
    touched["today"] = new Date().toISOString();
    const second = await read({ limit: 3 });
    assert.deepEqual(said(second), [["old", 4], ["today", 0], ["today", 4]]);
    assert.deepEqual(second.left, { old: { before: days(10, 3), turns: [[0, 3]] } });
    await mark(second);

    // With its fill of newer turns a dream opens no conversation for what was left in it.
    convs["today"]!.push(turn(5, { at: new Date().toISOString() }), turn(6, { at: new Date().toISOString() }));
    touched["today"] = new Date().toISOString();
    opened = [];
    const third = await read({ limit: 2 });
    assert.deepEqual([said(third), opened, third.left], [[["today", 5], ["today", 6]], ["today"], second.left]);
    await mark(third);

    const rest = [await read({ limit: 3 })];
    await mark(rest[0]!);
    rest.push(await read({ limit: 3 }));
    await mark(rest[1]!);
    assert.deepEqual(rest.map(said), [[["old", 1], ["old", 2], ["old", 3]], [["old", 0]]]);
    assert.deepEqual([rest[1]!.left, rest[1]!.more, (await read()).count], [{}, undefined, 0], "nothing is left, and nothing was read twice");
  });

  it("what was left is let go once it is older than a dream reads; marks from before a dream kept what it left are read the same way", async () => {
    const days = (n: number, minute = 0) => new Date(NOW - n * 86_400_000 + minute * 60_000).toISOString();
    convs = { long: [turn(0, { at: days(13, 0) }), turn(1, { at: days(13, 1) }), turn(2, { at: days(2) }), turn(3, { at: days(1) })] };
    const first = await read({ limit: 1, days: 14 });
    assert.deepEqual([said(first), first.left], [[["long", 3]], { long: { before: days(2), turns: [[0, 2]] } }]);
    await mark(first);
    // A dream that reads a week back takes the turn of two days ago, and the two of thirteen days ago are gone.
    const week = await read({ limit: 1, days: 7 });
    assert.deepEqual([said(week), week.left, week.more], [[["long", 2]], {}, undefined]);
    await mark(week);
    assert.equal((await read({ days: 14 })).count, 0);

    // An older dream's marks: it read oldest first, and is two turns into a conversation of six.
    await rm(dir, { recursive: true, force: true });
    dir = await mkdtemp(join(tmpdir(), "strut-dream-turns-"));
    convs = { c: Array.from({ length: 6 }, (_, n) => turn(n, { at: days(5, n) })) };
    await mark({ cursor: { c: 1 }, since: days(6) });
    const behind = await read({ limit: 2 });
    assert.deepEqual([said(behind), behind.cursor, behind.left], [[["c", 4], ["c", 5]], { c: 5 }, { c: { before: days(5, 3), turns: [[2, 3]] } }]);
  });

  it("a dream on a Concept branch keeps marks of its own: it starts where main's dream is, never moves main's, and a branch made again under the name starts so too", async () => {
    await mark({ cursor: { "c-1": 0 } });
    const onTry = await read({}, ctxOn("try"));
    assert.deepEqual(onTry.turns.map((t) => t.turn), [1, 2], "from main's marks");
    await mark(onTry, ctxOn("try"));
    assert.equal((await read({}, ctxOn("try"))).count, 0, "the branch's marks moved");
    assert.deepEqual((await read()).turns.map((t) => t.turn), [1, 2], "main's did not");
    assert.equal((await read({}, ctxOn("other"))).count, 2, "nor another branch's");
    assert.deepEqual((await read({}, ctxOn("try", "2026-11-15T00:00:00.000Z"))).turns.map((t) => t.turn), [1, 2], "dropped and made again: from main's");
  });

  it("a limit leaves the older turns for the next dream; no dream reads further back than its days; no tree, no dream", async () => {
    const capped = await read({ limit: 2 });
    assert.deepEqual([capped.count, capped.more, capped.cursor, capped.turns.map((t) => t.turn)], [2, true, { "c-1": 2 }, [1, 2]]);
    await mark(capped);
    assert.deepEqual((await read({ limit: 2 })).turns.map((t) => t.turn), [0]);

    // The text has a cap of its own: what does not fit waits, and one too long for all of it goes alone.
    await rm(dir, { recursive: true, force: true });
    dir = await mkdtemp(join(tmpdir(), "strut-dream-turns-"));
    const all = await read();
    const short = await read({ chars: all.text.length - 1 });
    assert.deepEqual([short.count, short.more], [all.count - 1, true]);
    assert.ok(short.text.length < all.text.length);
    const alone = await read({ chars: 1 });
    assert.deepEqual([alone.count, alone.more], [1, true]);
    let left = 0;
    for (let i = 0; i < all.count; i++) {
      const next = await read({ chars: 1 });
      left += next.count;
      await mark(next);
    }
    assert.deepEqual([left, (await read()).count], [all.count, 0], "one a dream, each once");

    await rm(dir, { recursive: true, force: true });
    dir = await mkdtemp(join(tmpdir(), "strut-dream-turns-"));
    convs = { old: [turn(0, { at: new Date(NOW - 30 * 86_400_000).toISOString() }), turn(1, { at: at(5), prompt: "recent" })] };
    const firstEver = await read({ days: 14 });
    assert.deepEqual([firstEver.turns.map((t) => t.said), firstEver.cursor], [["recent"], { old: 1 }], "the mark moves past what the window left out");

    root = false;
    await assert.rejects(read(), /there is no Concept "Personal" to tend/);
    await assert.rejects(() => turns.run(turns.input.parse({}), { services: { dataDir: dir } } as never) as Promise<unknown>, /needs the conversation index/);
  });
});

describe("dream/root: the tree a dream tends", () => {
  /** A server that seeded `concepts`, and holds every root under the set `stampedAs` says. */
  const rootOf = async (cfg: { root?: string }, concepts?: Parameters<typeof hostConcepts>[0], stampedAs: (name: string) => string | undefined = (name) => MEMORY_ROOTS[name]?.prefix) => {
    const fromGit = async (names: string[]) => new Map(names.flatMap((name) => (stampedAs(name) ? [[name, { set: stampedAs(name) }]] : [])));
    const services = { conceptFiles: conceptFiles(hostConcepts(concepts).sets), conceptSources: { fromGit } };
    return ((await dreamRoot.run(dreamRoot.input.parse(cfg), { services } as never)) as { name: string }).name;
  };

  it("is the root this server seeded; one it is given wins", async () => {
    assert.equal(await rootOf({}, { personal: true }), "Personal");
    assert.equal(await rootOf({}, { organization: true }), "Organization");
    assert.equal(await rootOf({ root: "Job" }, { organization: true }), "Job");
    assert.equal(await rootOf({ root: "  " }, { organization: true }), "Organization", "an empty one is none");
  });

  it("is never a Concept made here that merely has a root's name, and a server with none has no tree to tend", async () => {
    await assert.rejects(rootOf({}, { organization: true }, () => undefined), /there is no tree to tend/);
    await assert.rejects(rootOf({}, { organization: true }, () => "pkg/acme/things/"), /there is no tree to tend/, "nor a package's");
    await assert.rejects(rootOf({}, {}), /there is no tree to tend/);
    await assert.rejects(async () => dreamRoot.run({}, { services: {} } as never), /there is no tree to tend/, "no Concepts at all");
  });
});

describe("dream/done keeps how far the graph was read, beside the turns", () => {
  let dir = "";
  beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "strut-dream-marks-"))));
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const ctxOn = (branch?: string) => ({ services: { dataDir: dir, branches: { get: async () => ({ createdAt: "2026-12-01T00:00:00.000Z" }) } }, ...(branch ? { branch } : {}) }) as never;
  const mark = (cfg: Record<string, unknown>, ctx = ctxOn()) => done.run(done.input.parse({ cursor: {}, ...cfg }), ctx);
  const state = (branch?: string) => readState(dir, "Personal", branch ? { name: branch, createdAt: "2026-12-01T00:00:00.000Z" } : undefined);
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const [monday, tuesday, sunday] = [ago(2), ago(1), ago(3)];
  const changes = (at: string, more: Record<string, unknown> = {}) => ({ points: { StrutJob: { at } }, seen: {}, ...more });

  it("moves forward only, each mark and each type on its own, and one left out stays where it was", async () => {
    await mark({ cursor: { "c-1": 3 }, changes: { points: { StrutJob: { at: monday, ref: "b" }, StrutArtifact: { at: monday } }, seen: {}, use: monday } });
    assert.deepEqual([(await state())!.marks, (await state())!.changes, (await state())!.use], [{ "c-1": 3 }, { StrutJob: { at: monday, ref: "b" }, StrutArtifact: { at: monday } }, monday]);
    // An hour's dream that said nothing of the tree's use, and one whose caller gave no mark at all.
    await mark({ changes: changes(tuesday) });
    await mark({ cursor: { "c-1": 4 } });
    assert.deepEqual([(await state())!.marks, (await state())!.changes, (await state())!.use], [{ "c-1": 4 }, { StrutJob: { at: tuesday }, StrutArtifact: { at: monday } }, monday]);
    await mark({ changes: { points: { StrutJob: { at: sunday }, StrutArtifact: { at: monday, ref: "a" } }, seen: {}, use: sunday } });
    assert.deepEqual([(await state())!.changes, (await state())!.use], [{ StrutJob: { at: tuesday }, StrutArtifact: { at: monday, ref: "a" } }, monday], "never back, and among records of one moment by their ref");
  });

  it("what was read of each record is remembered for a week, the latest of it", async () => {
    const seen = (at: string, stamp: number) => ({ at, read: { stamp, words: "w", all: "a" } });
    await mark({ changes: changes(sunday, { seen: { a: seen(sunday, 1), old: seen(ago(8), 1) } }) });
    assert.deepEqual((await state())!.seen, { a: seen(sunday, 1) });
    await mark({ changes: changes(monday, { seen: { a: seen(monday, 2), b: { at: monday } } }) });
    assert.deepEqual((await state())!.seen, { a: seen(monday, 2), b: { at: monday } });
  });

  it("what a dream left unread is kept as that dream found it, of the turns and of each type on its own; one that says nothing of it leaves it", async () => {
    const stretch = (from: string, to: string) => ({ from: { at: from }, to: { at: to, ref: "r" } });
    await mark({ left: { "c-1": { before: monday, turns: [[0, 4]] }, "c-2": { before: sunday, turns: [[2, 2]] } }, changes: changes(tuesday, { left: { StrutJob: [stretch(sunday, monday)], Error: [stretch(sunday, monday)] } }) });
    assert.deepEqual([(await state())!.left, (await state())!.behind], [{ "c-1": { before: monday, turns: [[0, 4]] }, "c-2": { before: sunday, turns: [[2, 2]] } }, { StrutJob: [stretch(sunday, monday)], Error: [stretch(sunday, monday)] }]);
    // A dream that read no turns, and one type: the turns left and the other type's stretch stay.
    await mark({ changes: changes(tuesday, { left: { StrutJob: [] } }) });
    assert.deepEqual([Object.keys((await state())!.left!), (await state())!.behind], [["c-1", "c-2"], { Error: [stretch(sunday, monday)] }]);
    // The next took one conversation's and the last stretch: what it gives is all there is.
    await mark({ left: { "c-1": { before: sunday, turns: [[0, 1]] } }, changes: changes(tuesday, { left: { Error: [] } }) });
    assert.deepEqual([(await state())!.left, (await state())!.behind], [{ "c-1": { before: sunday, turns: [[0, 1]] } }, undefined]);
    await mark({ left: {} });
    assert.equal((await state())!.left, undefined);
  });

  it("what a tree's dreams cost is added up by the day, and dream/done says the day's so far", async () => {
    const spent = async (cfg: Record<string, unknown>, ctx = ctxOn()) => ((await mark(cfg, ctx)) as { spent: number }).spent;
    assert.deepEqual([await spent({ cost: 0.4 }), await spent({}), await spent({ cost: 0.25 })], [0.4, 0.4, 0.65]);
    assert.deepEqual((await state())!.spent, { day: new Date().toISOString().slice(0, 10), cost: 0.65 });
    assert.equal(await spent({ cost: 1 }, ctxOn("try")), 1.65, "a branch starts from main's day, and keeps its own");
    assert.equal((await state())!.spent!.cost, 0.65);
  });

  it("a dream on a Concept branch starts from main's marks and never moves them", async () => {
    await mark({ cursor: { "c-1": 1 }, changes: changes(monday, { use: monday }) });
    assert.deepEqual([(await state("try"))!.changes, (await state("try"))!.use], [{ StrutJob: { at: monday } }, monday]);
    await mark({ changes: changes(tuesday) }, ctxOn("try"));
    assert.deepEqual([(await state("try"))!.changes, (await state())!.changes], [{ StrutJob: { at: tuesday } }, { StrutJob: { at: monday } }]);
  });
});

describe("what a run used, and what a dream did, off the run store", () => {
  const memory = (kept?: unknown[], opened: string[] = []): RunEvent => ({
    ts: "t", runId: "r", path: "orchestrator/memory", type: "step.end", stepType: "context/memory",
    output: { text: "…", ...(kept ? { kept } : {}) },
    nodes: opened.map((name) => ({ ref_id: name, node_type: "Concept", name, version: "v" })),
  });

  it("conceptsUsedIn: the Concepts picked for the turn and those it opened, once each, whether or not anything was picked", () => {
    assert.deepEqual(conceptsUsedIn([memory([{ node_type: "Concept", name: "Refunds" }, { node_type: "StrutApp", name: "store" }], ["Organization", "Refunds"])]), ["Refunds", "Organization"]);
    assert.deepEqual(conceptsUsedIn([memory([])]), [], "asked, and nothing bore on the message");
assert.deepEqual(conceptsUsedIn([memory(undefined, ["Organization"])]), ["Organization"], "no decision model, or a pick that failed: what the turn opened was used all the same");
    assert.equal(conceptsUsedIn([]), null, "a run with no log says nothing");
  });

  it("cycleOf: a dream that read turns or records is a cycle, with a lesson nobody said by what happened; one that read neither is none", () => {
    const run = (output: Record<string, unknown>) => ({ runId: "1", workflow: "dream", status: "success", startedAt: "2026-12-08T10:00:00.000Z", input: { source: "Assistant Conversations" }, output: { root: "Organization", ...output } }) as unknown as RunSummary;
    assert.equal(cycleOf(run({ turns: 0, changes: 0 })), null);
    assert.equal(cycleOf(run({ turns: 0 })), null);
    const c = cycleOf(run({ turns: 0, changes: 3, lessons: [{ concept: "Store", claim: "A field is renamed in the store too", happened: "a renamed field broke the store", change: "a line on Store" }, { concept: "Sell online", change: "a goal" }] }))!;
    assert.deepEqual([c.tree, c.turns, c.changes], ["Organization", 0, 3]);
    assert.deepEqual(c.lessons, [
      { happened: "a renamed field broke the store", concept: "Store", claim: "A field is renamed in the store too", change: "a line on Store" },
      { concept: "Sell online", change: "a goal" },
    ]);
    assert.ok(!("changes" in cycleOf(run({ turns: 2 }))!), "a dream from before it read the graph");
  });
});

describe("context/run: a run as a judge reads it", () => {
  const brief = async (cfg: Record<string, unknown>) => ((await contextRun.run(contextRun.input.parse(cfg), undefined as never)) as { text: string }).text;

  it("what it was asked, what it returned and the pages it opened, as text", async () => {
    assert.equal(
      await brief({ input: { prompt: "summarise Monday" }, output: { text: "Three lines." }, concepts: ["Personal", "Writing"] }),
      'WHAT IT WAS ASKED:\n{\n  "prompt": "summarise Monday"\n}\n\nWHAT IT RETURNED:\n{\n  "text": "Three lines."\n}\n\nCONCEPT PAGES IT OPENED: Personal, Writing',
    );
    assert.equal(await brief({ input: "hi", error: { message: "boom", stack: "…" } }), "WHAT IT WAS ASKED:\nhi\n\nIT FAILED WITH:\nboom\n\nCONCEPT PAGES IT OPENED: none");
    assert.equal(await brief({}), "WHAT IT WAS ASKED:\n(nothing)\n\nWHAT IT RETURNED:\n(nothing)\n\nCONCEPT PAGES IT OPENED: none");
  });

  it("a large output never reaches the prompt whole: its head and its tail are kept", async () => {
    const big = `START ${"x".repeat(50_000)} END`;
    const text = await brief({ input: "q", output: big, max: 1000 });
    assert.ok(text.length < 1300, String(text.length));
    assert.match(text, /WHAT IT RETURNED:\nSTART x+\n\[…\d+ characters left out…\]\nx+ END/);
  });
});

describe("conceptsOpenedIn: the pages a run's log says it opened", () => {
  const end = (nodes: RunEvent["nodes"]): RunEvent => ({ ts: "t", runId: "r", path: "wf/s", type: "step.end", nodes });
  const page = (name: string, version?: string, extra: object = {}) => ({ ref_id: `ref-${name}`, node_type: "Concept", name, ...(version ? { version } : {}), ...extra });

  it("by name, first opened first; null when the log cannot say", () => {
    assert.deepEqual(conceptsOpenedIn([end([page("Job", "v1")]), end([page("Planning", "v2"), page("Job", "v3")]), end([{ ref_id: "f", node_type: "Function", name: "main" }])]), ["Job", "Planning"]);
    assert.deepEqual(conceptsOpenedIn([{ ts: "t", runId: "r", path: "wf", type: "run.start" }]), [], "a run that named no Concept opened none");
    assert.deepEqual(conceptsOpenedIn([end([page("Theirs", "v", { peer: "acme" })])]), [], "another strut's page is not this graph's");
    assert.equal(conceptsOpenedIn([]), null, "no such run");
    assert.equal(conceptsOpenedIn([end([page("Job")])]), null, "a run from before reads recorded a version: it says nothing either way");
  });
});
