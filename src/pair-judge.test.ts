/**
 * The PAIR JUDGE (src/pair-judge.ts, plans/job-evals.md item 4), with a
 * stand-in judge over prepared deliverables: each pair is asked twice with
 * the order swapped, two answers that disagree count as `same`, a
 * contaminated replay is never shown to the judge, and the tally (wins,
 * losses, ties, the sign test, each side's medians) comes out as counted by
 * hand. The judge's two folders read through the work capability as
 * `X.job/…` and `Y.job/…`.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { combine, createPairJudge, median, pairFolders, renderDeliverable, signTest, type JudgeAnswer, type JudgeAsk, type PairReplay } from "./pair-judge.js";
import type { ReplayDeliverable } from "./replay.js";
import { workCapability } from "./work.js";

const deliverable = (text: string, extra: Partial<ReplayDeliverable> = {}): ReplayDeliverable => ({ text, artifacts: [], held: [], notes: [], ...extra });

describe("the sign test and medians", () => {
  it("is the two-sided exact binomial tail", () => {
    assert.equal(signTest(0, 0), undefined);
    const near = (a: number | undefined, b: number) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-12, `${a} ≈ ${b}`);
    near(signTest(1, 1), 1);
    near(signTest(5, 0), 0.0625);
    near(signTest(0, 5), 0.0625);
    // 2 · (C(10,0) + C(10,1) + C(10,2)) / 2^10
    near(signTest(8, 2), (2 * (1 + 10 + 45)) / 1024);
    assert.ok(Math.abs(signTest(60, 40)! - 0.0569) < 0.001);
  });
  it("takes the middle, or the mean of the two middles", () => {
    assert.equal(median([]), undefined);
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 3, 2]), 2.5);
  });
  it("counts two answers that disagree as the same", () => {
    // base was X first: X then Y is base both times.
    assert.equal(combine("base", { better: "X", reason: "" }, { better: "Y", reason: "" }), "base");
    assert.equal(combine("change", { better: "X", reason: "" }, { better: "Y", reason: "" }), "change");
    // The judge always picks the first place: a disagreement.
    assert.equal(combine("base", { better: "X", reason: "" }, { better: "X", reason: "" }), "same");
    assert.equal(combine("base", { better: "same", reason: "" }, { better: "Y", reason: "" }), "same");
    assert.equal(combine("base", { better: "same", reason: "" }, { better: "same", reason: "" }), "same");
  });
});

describe("a test's pairs, judged by a stand-in", () => {
  let dataDir: string;
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "pair-judge-"));
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it("asks twice with the order swapped, counts a disagreement as same, and totals per case and overall", async () => {
    const asks: JudgeAsk[] = [];
    // The stand-in: on pair 0 of case A it prefers whatever says "good"; on
    // pair 1 it always picks the first place (a disagreement); on pair 2 it
    // prefers the base side's deliverable.
    const judge = async (ask: JudgeAsk): Promise<JudgeAnswer> => {
      asks.push(ask);
      const has = (r: PairReplay, w: string) => (r.deliverable.text ?? "").includes(w);
      if (has(ask.x, "biased") || has(ask.y, "biased")) return { better: "X", reason: `X came first (${ask.x.run})` };
      if (has(ask.x, "good")) return { better: "X", reason: "X is good" };
      if (has(ask.y, "good")) return { better: "Y", reason: "Y is good" };
      return { better: "same", reason: "alike" };
    };
    // The coin: base first, then change first, alternating.
    let flip = false;
    const pairs = createPairJudge({ dataDir, judge, coin: () => (flip = !flip) });
    const rec = (c: string, side: "base" | "change", run: string, text: string, costUsd: number, ms: number, contaminated = false) =>
      pairs.record({ test: "t1", case: c, side, request: `request ${c}`, run, deliverable: deliverable(text), dirs: {}, costUsd, ms, ...(contaminated ? { contaminated } : {}) });

    // Case A: three replays a side. Arriving out of step: a pair is judged when its second side lands.
    assert.equal(await rec("A", "base", "a-b0", "plain", 1, 100), null);
    assert.equal(await rec("A", "base", "a-b1", "biased plain", 2, 200), null);
    const p0 = await rec("A", "change", "a-c0", "good", 3, 300);
    const p1 = await rec("A", "change", "a-c1", "biased other", 4, 400);
    assert.equal(await rec("A", "change", "a-c2", "plain", 5, 500), null);
    const p2 = await rec("A", "base", "a-b2", "good", 6, 600);
    // Case B: the change side named the original job.
    assert.equal(await rec("B", "base", "b-b0", "good", 1, 1000), null);
    const pb = await rec("B", "change", "b-c0", "good", 9, 9000, true);

    // Each judged pair was asked twice, the second time with X and Y swapped.
    assert.equal(asks.length, 6, "three pairs judged, two asks each; the contaminated one never asked");
    for (let i = 0; i < asks.length; i += 2) {
      assert.equal(asks[i]!.x.run, asks[i + 1]!.y.run, "swapped: the first X is the second Y");
      assert.equal(asks[i]!.y.run, asks[i + 1]!.x.run, "swapped: the first Y is the second X");
      assert.equal(asks[i]!.request, "request A");
    }
    // The coin put base first on pair 0, change first on pair 1.
    assert.equal(asks[0]!.x.run, "a-b0");
    assert.equal(asks[2]!.x.run, "a-c1");

    assert.equal(p0?.better, "change");
    assert.deepEqual(p0?.reasons, ["Y is good", "X is good"]);
    assert.equal(p1?.better, "same", "X both times is a disagreement: same");
    assert.equal(p1?.reasons[0], "X came first (a-c1)");
    assert.equal(p1?.reasons[1], "X came first (a-b1)");
    assert.equal(p2?.better, "base");
    assert.equal(pb?.contaminated, "change");
    assert.equal(pb?.better, "same");
    assert.deepEqual([p0?.pair, p1?.pair, p2?.pair], [0, 1, 2]);
    assert.deepEqual(p0?.cost, { base: 1, change: 3 });
    assert.deepEqual(p0?.ms, { base: 100, change: 300 });

    const view = await pairs.view("t1");
    assert.ok(view);
    const a = view.cases.find((c) => c.case === "A")!;
    assert.equal(a.request, "request A");
    assert.deepEqual({ wins: a.tally.wins, losses: a.tally.losses, same: a.tally.same, contaminated: a.tally.contaminated, p: a.tally.p }, { wins: 1, losses: 1, same: 1, contaminated: 0, p: a.tally.p });
    assert.ok(Math.abs(a.tally.p! - 1) < 1e-12);
    assert.deepEqual(a.tally.median, { costUsd: { base: 2, change: 4 }, ms: { base: 200, change: 400 } });
    assert.equal(a.pairs.length, 3);
    assert.equal(a.pairs[0]!.deliverables.change.text, "good");
    const b = view.cases.find((c) => c.case === "B")!;
    assert.deepEqual({ wins: b.tally.wins, losses: b.tally.losses, same: b.tally.same, contaminated: b.tally.contaminated }, { wins: 0, losses: 0, same: 0, contaminated: 1 });
    assert.equal(b.tally.p, undefined);
    // Overall: the contaminated replay is in no median.
    assert.deepEqual(
      { wins: view.overall.wins, losses: view.overall.losses, same: view.overall.same, contaminated: view.overall.contaminated, p: view.overall.p },
      { wins: 1, losses: 1, same: 1, contaminated: 1, p: 1 },
    );
    assert.deepEqual(view.overall.median, { costUsd: { base: 1.5, change: 4 }, ms: { base: 400, change: 400 } });
    assert.equal(view.waiting, 0);

    // On disk: a new judge over the same directory reads the same tally.
    const again = await createPairJudge({ dataDir, judge }).summary("t1");
    assert.deepEqual(again, view.overall);
  });

  it("records two replays that end together without losing either", async () => {
    let asked = 0;
    const pairs = createPairJudge({
      dataDir,
      judge: async () => (asked++, { better: "same", reason: "" }),
    });
    await Promise.all(
      [0, 1, 2, 3].flatMap((i) => (["base", "change"] as const).map((side) => pairs.record({ test: "t2", case: "C", side, request: "r", run: `${side}-${i}`, deliverable: deliverable("x"), dirs: {}, costUsd: 0, ms: 0 }))),
    );
    const view = await pairs.view("t2");
    assert.equal(view?.cases[0]?.pairs.length, 4);
    assert.equal(asked, 8);
    assert.equal(view?.overall.same, 4);
  });
});

describe("what the judge reads", () => {
  it("shows both deliverables and reads their folders as X.… and Y.…", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pair-files-"));
    try {
      await mkdir(join(dir, "x"), { recursive: true });
      await mkdir(join(dir, "y"), { recursive: true });
      await writeFile(join(dir, "x", "notes.md"), "X's notes");
      await writeFile(join(dir, "y", "notes.md"), "Y's notes");
      const replay = (run: string, job: string, d: ReplayDeliverable): PairReplay => ({ case: "A", side: "base", k: 0, run, dirs: { job }, deliverable: d, costUsd: 0, ms: 0, at: "" });
      const x = replay("rx", join(dir, "x"), deliverable("Done.", { artifacts: [{ title: "Notes", path: "notes.md" }, { title: "Tracker", kind: "app", app: "tracker" }] }));
      const y = replay("ry", join(dir, "y"), deliverable("Opened a PR.", { held: [{ kind: "pull-request", file: "h.json", title: "Add tracker", head: "feature/t", base: "main" }], notes: [{ kind: "asked", job: "j", runId: "r", question: "Blue or green?", answer: "Go with your defaults." }] }));
      const sx = renderDeliverable("X", { ...x, shots: { tracker: "tracker.png" }, dirs: { ...x.dirs, shots: dir } });
      assert.match(sx, /DELIVERABLE X/);
      assert.match(sx, /file X\.job\/notes\.md/);
      assert.match(sx, /the app "tracker"/);
      assert.match(sx, /"tracker": X\.shots\/tracker\.png/);
      const sy = renderDeliverable("Y", y);
      assert.match(sy, /a pull request \(held, never sent\): "Add tracker" from feature\/t into main/);
      assert.match(sy, /asked: Blue or green\?\n {2}answered: Go with your defaults\./);
      // Neither names the replay's run, side or the other deliverable.
      assert.doesNotMatch(sx + sy, /rx|ry|base|change/);

      const cap = workCapability({ root: { workflow: "judge-pair", runId: "pair" }, runs: [], concepts: [], files: pairFolders(x, y) });
      assert.deepEqual(await cap.read(""), { path: "", kind: "folder", entries: ["X.job/", "Y.job/"] });
      assert.equal(((await cap.read("X.job/notes.md")) as { text: string }).text, "X's notes");
      assert.equal(((await cap.read("Y.job/notes.md")) as { text: string }).text, "Y's notes");
      await assert.rejects(cap.read("Y.job/../x/notes.md"), /outside/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
