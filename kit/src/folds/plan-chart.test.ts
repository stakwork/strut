import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { planChart, type PlanChartItem } from "./plan-chart.js";

/** A line of nine, each after the one before (the shape of most plans). */
const LINE: PlanChartItem[] = Array.from({ length: 9 }, (_, n) => ({
  id: `s${n}`,
  title: `Step ${n}`,
  state: n < 3 ? "done" : "planned",
  after: n ? [`s${n - 1}`] : [],
  ...(n === 3 ? { jobs: ["j-3"] } : {}),
}));

/** Eight items: two after the same one, joined again, and two for later. */
const FORK: PlanChartItem[] = [
  { id: "pin", title: "Pin a message", state: "done", after: [], jobs: ["j-pin"] },
  { id: "list", title: "Pinned list in a chat", state: "done", after: ["pin"], jobs: ["j-list"] },
  { id: "sync", title: "Pins on every device", state: "planned", after: ["pin"], jobs: ["j-sync-1", "j-sync-2"] },
  { id: "groups", title: "Pins in group chats", state: "planned", after: ["list", "sync"] },
  { id: "notify", title: "Pin from a notification", state: "later", after: ["pin"] },
  { id: "assistant", title: "The assistant reads pins", state: "planned", after: ["groups"] },
  { id: "find", title: "Find a pinned message", state: "planned", after: ["assistant"] },
  { id: "folders", title: "Pinned folders", state: "later" },
];

const at = (c: ReturnType<typeof planChart>) => Object.fromEntries(c.nodes.map((n) => [n.id, [n.col, n.row]]));

describe("planChart", () => {
  it("a line of items is one row, an arrow from each to the next", () => {
    const c = planChart(LINE);
    assert.deepEqual([c.cols, c.rows], [9, 1]);
    assert.deepEqual(c.nodes.map((n) => [n.col, n.row]), LINE.map((_, n) => [n, 0]));
    assert.deepEqual(c.edges, LINE.slice(1).map((_, n) => ({ from: `s${n}`, to: `s${n + 1}` })));
    assert.deepEqual(c.later, []);
  });

  it("a fork is two rows in one column, joined again; later items are no nodes, only their titles", () => {
    const c = planChart(FORK);
    assert.deepEqual(at(c), { pin: [0, 0], list: [1, 0], sync: [1, 1], groups: [2, 0], assistant: [3, 0], find: [4, 0] });
    assert.deepEqual([c.cols, c.rows], [5, 2]);
    assert.deepEqual(
      c.edges.map((e) => `${e.from}>${e.to}`),
      ["pin>list", "pin>sync", "list>groups", "sync>groups", "groups>assistant", "assistant>find"],
    );
    assert.deepEqual(c.later, ["Pin from a notification", "Pinned folders"]);
  });

  it("marks: done and dropped as the plan says, running when its job runs now, started when it has a job; a tap opens its newest job", () => {
    const c = planChart([...FORK, { id: "old", title: "Old idea", state: "dropped", after: ["pin"] }], new Set(["j-sync-2"]));
    const mark = Object.fromEntries(c.nodes.map((n) => [n.id, n.mark]));
    assert.deepEqual(mark, { pin: "done", list: "done", sync: "running", groups: "planned", assistant: "planned", find: "planned", old: "dropped" });
    assert.equal(c.nodes.find((n) => n.id === "sync")!.job, "j-sync-2");
    assert.equal(planChart(FORK).nodes.find((n) => n.id === "sync")!.mark, "started");
    assert.equal(c.nodes.find((n) => n.id === "groups")!.job, undefined);
    assert.deepEqual(planChart(LINE).nodes.map((n) => n.mark).slice(2, 5), ["done", "started", "planned"]);
  });

  it("an arrow another path implies is dropped, so none runs through a node", () => {
    const c = planChart([
      { id: "a", title: "A" },
      { id: "b", title: "B", after: ["a"] },
      { id: "c", title: "C", after: ["a", "b"] },
    ]);
    assert.deepEqual(c.edges.map((e) => `${e.from}>${e.to}`), ["a>b", "b>c"]);
    assert.deepEqual(at(c), { a: [0, 0], b: [1, 0], c: [2, 0] });
  });

  it("an item keeps the row of what it comes after when it is free", () => {
    const c = planChart([
      { id: "a", title: "A" },
      { id: "b", title: "B", after: ["a"] },
      { id: "c", title: "C", after: ["a"] },
      { id: "d", title: "D", after: ["c"] },
      { id: "e", title: "E" },
    ]);
    assert.deepEqual(at(c), { a: [0, 0], e: [0, 1], b: [1, 0], c: [1, 1], d: [2, 1] });
  });

  it("an after naming itself, nothing, a later item or closing a loop is no arrow", () => {
    const c = planChart([
      { id: "a", title: "A", after: ["a", "nowhere"] },
      { id: "b", title: "B", after: ["c"] },
      { id: "c", title: "C", after: ["b"] },
      { id: "d", title: "D", after: ["x"] },
      { id: "x", title: "X", state: "later" },
    ]);
    assert.deepEqual(at(c), { a: [0, 0], b: [1, 1], c: [0, 1], d: [0, 2] });
    assert.deepEqual(c.edges.map((e) => `${e.from}>${e.to}`), ["c>b"]);
    assert.deepEqual(c.later, ["X"]);
  });

  it("no items, no chart", () => {
    assert.deepEqual(planChart([]), { nodes: [], edges: [], cols: 0, rows: 0, later: [] });
    assert.deepEqual(planChart([{ id: "x", title: "X", state: "later" }]), { nodes: [], edges: [], cols: 0, rows: 0, later: ["X"] });
  });
});
