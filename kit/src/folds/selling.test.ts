import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  addApp,
  appBrings,
  defaultCapUsd,
  hasHiddenSettings,
  newItemDefaults,
  removeApp,
  reserveUsd,
  runnableOf,
  sellingHints,
  sellingRows,
  setPrice,
  setPublic,
  setShown,
  setSignIn,
  setUsage,
  setVisitorKey,
  setVisitorLimit,
  sameSurface,
  visitorsLine,
  type SellingAppNeeds,
  type SellingItemInfo,
  type SellingSurface,
} from "./selling.js";

// The strut/selling app's edits of the public view's record (specs/API.md §17.1).

const record = (): SellingSurface => ({
  concepts: ["Law"],
  apps: [{ name: "acme/desk" }],
  steps: ["cve/lookup"],
  types: [],
  workflows: [{ name: "pr-review", runs: true }],
  runnable: [
    { kind: "workflow", name: "summarize-call", base: 0.25 },
    { kind: "step", name: "cve/lookup", base: 0.01 },
  ],
});

const info = (over: Partial<SellingItemInfo> = {}): SellingItemInfo => ({
  can: { spends: true, acts: false, code: false },
  costs: { days: 30, runs: 41, measured: 41, average: 0.08, highest: 0.31 },
  input: true,
  owner: "ada-1",
  wallet: true,
  gateway: true,
  ...over,
});

describe("the selling fold: the record", () => {
  it("lists every workflow it runs or shows, and edits leave the rest of the record as it was", () => {
    const s = record();
    assert.deepEqual(sellingRows(s), ["summarize-call", "pr-review"]);
    assert.deepEqual(sellingRows(s, ["gone"]), ["gone", "summarize-call", "pr-review"]);
    const off = setPublic(s, "summarize-call", false);
    assert.equal(runnableOf(off, "summarize-call"), undefined);
    assert.deepEqual(off.runnable, [{ kind: "step", name: "cve/lookup", base: 0.01 }], "the step is kept");
    assert.deepEqual([off.apps, off.concepts, off.steps], [s.apps, s.concepts, s.steps]);
    assert.deepEqual(record(), s, "nothing edited in place");
    const on = setPublic(s, "pr-review", true, { dailyCapUsd: 5 });
    assert.deepEqual(runnableOf(on, "pr-review"), { dailyCapUsd: 5, kind: "workflow", name: "pr-review" });
    assert.ok(sameSurface(setPrice(setPrice(s, "summarize-call", "base", 1), "summarize-call", "base", 0.25), s));
    assert.deepEqual(runnableOf(setPrice(s, "summarize-call", "base", undefined), "summarize-call"), { kind: "workflow", name: "summarize-call" });
  });

  it("the usage switch adds a markup and the per-run cap it needs, and takes the markup back alone", () => {
    const on = setUsage(record(), "summarize-call", true, 0.31);
    assert.deepEqual(runnableOf(on, "summarize-call"), { kind: "workflow", name: "summarize-call", base: 0.25, markup: 1.5, capUsd: 1 });
    assert.equal(reserveUsd(runnableOf(on, "summarize-call")!), 1.75);
    const off = setUsage(on, "summarize-call", false);
    assert.deepEqual(runnableOf(off, "summarize-call"), { kind: "workflow", name: "summarize-call", base: 0.25, capUsd: 1 });
    assert.deepEqual([defaultCapUsd(), defaultCapUsd(0.64), defaultCapUsd(3.2)], [1, 2, 7]);
  });

  it("past runs come with how it's built, and the settings' dot says when a hidden one is not its default", () => {
    let s = record();
    assert.equal(hasHiddenSettings(s, "summarize-call"), false);
    s = setShown(s, "summarize-call", "runs", true);
    assert.deepEqual(s.workflows.find((w) => w.name === "summarize-call"), { name: "summarize-call", runs: true });
    assert.equal(hasHiddenSettings(s, "summarize-call"), true);
    s = setShown(s, "summarize-call", "definition", false);
    assert.equal(s.workflows.some((w) => w.name === "summarize-call"), false);
    assert.equal(hasHiddenSettings(setUsage(record(), "summarize-call", true), "summarize-call"), false, "the cap usage needs shows in the row");
    assert.equal(hasHiddenSettings(setPrice(record(), "summarize-call", "capUsd", 2), "summarize-call"), true);
  });

  it("says before a save what it would refuse", () => {
    const free = { kind: "workflow" as const, name: "pr-review" };
    assert.deepEqual(sellingHints(free, info()), ["Free and it calls a model: set the most you cover in a day."]);
    assert.deepEqual(sellingHints({ ...free, ...newItemDefaults(info()) }, info()), []);
    assert.deepEqual(sellingHints({ ...free, base: 1 }, info({ wallet: false, owner: undefined, input: false })), [
      "It declares no input, so strangers can't run it yet.",
      "Set up a wallet on Earnings to charge, or make it free.",
      "It calls a model and has no owner to pay for strangers' runs.",
    ]);
    assert.deepEqual(sellingHints({ ...free, markup: 2 }, undefined), ["Charging for usage needs the most one run may spend."]);
    assert.deepEqual(newItemDefaults(info({ can: { spends: false, acts: true, code: false } })), {});
  });
});

describe("the selling fold: public apps", () => {
  const needs: SellingAppNeeds = {
    app: { name: "bench", version: "v3", title: "Bench" },
    workflows: [
      { name: "pr-review", runs: true, checked: true, note: "its definition and versions, and every run" },
      { name: "score", runs: true, checked: true, note: "its definition and versions, and every run" },
      { name: "gone", runs: true, checked: false, note: "not a workflow on this strut server" },
    ],
    reads: [
      { name: "bench/read", checked: true, note: "a read of this server" },
      { name: "bench/write", checked: false, note: "a read of this server" },
    ],
    steps: [{ name: "cve/lookup", checked: true, note: "its schema" }],
    concepts: [{ name: "Bench", checked: true, note: "the root and every page under it (3), live" }],
  };

  it("adds an app with what it brings, and only that; removing it leaves the rest", () => {
    const s = record();
    const added = addApp(s, needs);
    assert.deepEqual(added.apps, [{ name: "acme/desk" }, { name: "bench", reads: ["bench/read"] }]);
    assert.deepEqual(added.workflows, [{ name: "pr-review", runs: true }, { name: "score", runs: true }]);
    assert.deepEqual([added.steps, added.concepts], [["cve/lookup"], ["Law", "Bench"]], "a line already there is not added twice");
    assert.deepEqual(added.runnable, s.runnable, "what anyone may run is not the app's to change");
    assert.deepEqual(record(), s, "nothing edited in place");
    assert.ok(sameSurface(addApp(added, needs), added), "adding it again changes nothing");

    const removed = removeApp(added, "bench");
    assert.deepEqual(removed.apps, [{ name: "acme/desk" }]);
    assert.deepEqual([removed.workflows, removed.concepts], [added.workflows, added.concepts]);
    assert.deepEqual(addApp({ workflows: [], runnable: [] }, { ...needs, workflows: [], reads: [], steps: [], concepts: [] }).apps, [{ name: "bench" }]);
  });

  it("says each line it brings, and one it does not add", () => {
    assert.deepEqual(appBrings(needs), [
      "pr-review — its definition and versions, and every run",
      "score — its definition and versions, and every run",
      "gone — not added: not a workflow on this strut server",
      "bench/read — a read of this server",
      "bench/write — not added: a read of this server",
      "cve/lookup — its schema",
      "Bench — the root and every page under it (3), live",
    ]);
    assert.deepEqual(appBrings({ app: needs.app, workflows: [], reads: [], steps: [], concepts: [] }), []);
  });
});

describe("the selling fold: visitors", () => {
  it("keeps the default absent, says the card's line, and keeps limits and the per-domain key", () => {
    const s = record();
    assert.equal(visitorsLine(s), "sign in with Sphinx, automatically, in their browser · 100 runs a day each");
    const lightning = setSignIn(s, "lnurl", true);
    assert.deepEqual(lightning.visitors, { signIn: ["sphinx", "key", "lnurl"] });
    assert.ok(sameSurface(setSignIn(lightning, "lnurl", false), s), "back to the default: absent");
    assert.deepEqual(setSignIn(s, "key", false).visitors, { signIn: ["sphinx"] }, "Sphinx alone is a choice, kept");
    const none = setSignIn(setSignIn(s, "key", false), "sphinx", false);
    assert.deepEqual(none.visitors, { signIn: [] });
    assert.equal(visitorsLine(none), "no sign-in: every visitor is anonymous");
    const limited = setVisitorLimit(setVisitorKey(s, true), "launchesPerDay", 20);
    assert.deepEqual(limited.visitors, { signIn: ["sphinx", "key"], visitorKey: "domain", limits: { launchesPerDay: 20 } });
    assert.equal(visitorsLine(limited), "sign in with Sphinx, automatically, in their browser · 20 runs a day each");
  });
});
