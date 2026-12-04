import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { WorkerInfo, WorkerType } from "../../kit/src/index.js";
import { WORKER_WORDS } from "./views/src/lib/worker-words.js";
import {
  formatExpectedSummary,
  homeLists,
  isFirstTimeUser,
  onboardingSegments,
  pickStarterType,
  practiceBannerText,
  qualifyingBannerText,
  typeStepBadge,
} from "./views/src/lib/worker-onboarding.js";

const en = WORKER_WORDS.en;

function makeType(overrides: Partial<WorkerType> = {}): WorkerType {
  return {
    name: "missing-word",
    title: "Find the missing word",
    app: "strut/tasks",
    payMsat: 50_000,
    qualifying: false,
    phase: "practicing",
    practice: { done: 0, need: 2, available: 3 },
    standing: false,
    waiting: 0,
    ...overrides,
  };
}

function makeInfo(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    actor: "p256:worker-1",
    status: "active",
    completedTasks: 0,
    xp: { sats: 0, level: 1, fromSats: 0, toSats: 1000 },
    balance: { totalMsat: 0, heldMsat: 0, withdrawableMsat: 0 },
    types: [makeType()],
    ...overrides,
  };
}

describe("worker onboarding pure logic", () => {
  it("isFirstTimeUser triggers only for active starting-level workers with 0 completedTasks", () => {
    assert.equal(isFirstTimeUser(makeInfo()), true);
    assert.equal(isFirstTimeUser(makeInfo({ xp: undefined, completedTasks: 0 })), true);
    assert.equal(isFirstTimeUser(makeInfo({ completedTasks: 1 })), false);
    assert.equal(isFirstTimeUser(makeInfo({ xp: { sats: 1000, level: 2, fromSats: 1000, toSats: 2500 } })), false);
    assert.equal(isFirstTimeUser(makeInfo({ status: "suspended" })), false);
    assert.equal(isFirstTimeUser(makeInfo({ status: "banned" })), false);
    // Older server omitting completedTasks must not falsely trigger onboarding.
    assert.equal(isFirstTimeUser({ status: "active", xp: { sats: 0, level: 1, fromSats: 0, toSats: 1000 } }), false);
  });

  it("pickStarterType puts the kind the page was opened on first, when it is a starter", () => {
    const bird = makeType({ name: "bird" });
    const invitedWithPractice = makeType({ name: "invited", practice: { done: 0, need: 2, available: 2 } });
    const invitedNoPractice = makeType({ name: "invited", phase: "qualifying", qualifying: true, practice: undefined, qualify: { done: 0, need: 3 } });
    // The invited kind has practice of its own: it is the starter.
    assert.equal(pickStarterType(makeInfo({ types: [bird, invitedWithPractice] }), { prefer: "invited" })?.type.name, "invited");
    // It has none: practice comes from another kind, and it waits.
    assert.equal(pickStarterType(makeInfo({ types: [bird, invitedNoPractice] }), { prefer: "invited" })?.type.name, "bird");
    // Drawn by another app (as a custom app's kind is): never the starter here.
    const elsewhere = makeType({ name: "invited", app: "acme/books" });
    assert.equal(pickStarterType(makeInfo({ types: [elsewhere, bird] }), { here: "strut/tasks", prefer: "invited" })?.type.name, "bird");
  });

  it("pickStarterType picks first open unlocked type with ready practice tests, else qualifying", () => {
    const locked = makeType({ name: "locked-type", locked: { type: "missing-word" } });
    const otherApp = makeType({ name: "other-app", app: "acme/custom" });
    const qualOnly = makeType({
      name: "qual-only",
      phase: "qualifying",
      qualifying: true,
      practice: undefined,
      qualify: { done: 0, need: 5 },
    });
    const withPractice = makeType({ name: "starter", practice: { done: 0, need: 3, available: 4 } });

    const picked = pickStarterType(
      makeInfo({ types: [locked, otherApp, qualOnly, withPractice] }),
      { here: "strut/tasks" },
    );
    assert.ok(picked);
    assert.equal(picked.type.name, "starter");
    assert.equal(picked.practice, true);
    assert.equal(picked.total, 3);

    // Fallback to qualifying when no practice tests are available.
    const fallback = pickStarterType(
      makeInfo({ types: [locked, otherApp, qualOnly] }),
      { here: "strut/tasks" },
    );
    assert.ok(fallback);
    assert.equal(fallback.type.name, "qual-only");
    assert.equal(fallback.practice, false);
    assert.equal(fallback.total, 5);

    // A type still practicing with nothing to practice is not a starter:
    // `qualifying` is true while practicing, but the phase decides.
    const emptyPractice = makeType({ name: "empty", qualifying: true, practice: { done: 0, need: 2, available: 0 } });
    assert.equal(pickStarterType(makeInfo({ types: [emptyPractice] }), { here: "strut/tasks" }), undefined);

    // None eligible when all types are already qualified without practice.
    const none = pickStarterType(
      makeInfo({ types: [makeType({ phase: "qualified", practice: undefined, qualifying: false })] }),
      { here: "strut/tasks" },
    );
    assert.equal(none, undefined);
  });

  it("onboardingSegments computes segmented progress cleanly", () => {
    assert.deepEqual(onboardingSegments(3, "welcome", 0), { segments: 4, filled: 1, current: 1 });
    assert.deepEqual(onboardingSegments(3, "task", 0), { segments: 4, filled: 2, current: 1 });
    assert.deepEqual(onboardingSegments(3, "result", 1), { segments: 4, filled: 2, current: 2 });
    assert.deepEqual(onboardingSegments(3, "task", 2), { segments: 4, filled: 4, current: 3 });
    assert.deepEqual(onboardingSegments(15, "task", 0).segments, 10);
  });

  it("typeStepBadge derives Learn, Practice X/Y, Test X/Y and Locked badges, and none once earning", () => {
    // Unseen intro + practicing 0/3 => Learn
    assert.deepEqual(
      typeStepBadge(makeType({ intro: "Look closely.", practice: { done: 0, need: 3, available: 3 } }), en, { seenIntro: false }),
      { label: "Learn", tone: "accent" },
    );
    // Seen intro + practicing 2/3 => Practice 2/3
    assert.deepEqual(
      typeStepBadge(makeType({ intro: "Look closely.", practice: { done: 2, need: 3, available: 3 } }), en, { seenIntro: true }),
      { label: "Practice 2/3", tone: "accent" },
    );
    // Qualifying 4/10 => Test 4/10
    assert.deepEqual(
      typeStepBadge(makeType({ phase: "qualifying", qualifying: true, qualify: { done: 4, need: 10 } }), en),
      { label: "Starter 4/10", tone: "accent" },
    );
    // Qualified => no badge: earning is the normal state
    assert.equal(typeStepBadge(makeType({ phase: "qualified", qualifying: false }), en), undefined);
    // Locked => Locked: qualify on <Type> first
    assert.deepEqual(
      typeStepBadge(
        makeType({ locked: { type: "basics", title: "Basics" } }),
        en,
        { labelOfType: (_n, title) => (typeof title === "string" ? title : "Basics") },
      ),
      { label: "Locked: qualify on Basics first", tone: "locked" },
    );
    // Older server without phase => undefined
    assert.equal(typeStepBadge(makeType({ phase: undefined }), en), undefined);
  });

  it("qualifyingBannerText and practiceBannerText format banners accurately", () => {
    assert.equal(
      qualifyingBannerText(
        makeType({ phase: "qualifying", qualifying: true, qualify: { done: 3, need: 10 }, payOn: "ok", payMsat: 50_000 }),
        en,
      ),
      "Starter task 4 of 10",
    );
    assert.equal(
      qualifyingBannerText(
        makeType({ phase: "qualifying", qualifying: true, qualify: { done: 3, need: 10 }, payOn: undefined, payMsat: 50_000 }),
        en,
      ),
      "Starter task 4 of 10",
    );
    assert.equal(
      qualifyingBannerText(
        makeType({ phase: "qualifying", qualifying: true, qualify: { done: 3, need: 10 }, payOn: "ok", payMsat: 0 }),
        en,
      ),
      "Starter task 4 of 10",
    );
    assert.equal(qualifyingBannerText(makeType({ phase: "qualified" }), en), undefined);
    assert.equal(
      practiceBannerText(makeType({ practice: { done: 1, need: 3, available: 3 } }), en),
      "Practice · 2 of 3",
    );
  });

  it("formatExpectedSummary handles primitives, arrays, single-key and multi-key objects", () => {
    assert.equal(formatExpectedSummary("remembered", en), "remembered");
    assert.equal(formatExpectedSummary(true, en), "Yes");
    assert.equal(formatExpectedSummary(false, en), "No");
    assert.equal(formatExpectedSummary({ word: "remembered" }, en), "remembered");
    assert.equal(formatExpectedSummary({ match: true, count: 2 }, en), "match: Yes · count: 2");
    assert.equal(formatExpectedSummary(["a", "b"], en), "a, b");
    assert.equal(formatExpectedSummary(undefined, en), undefined);
  });
});

describe("homeLists: the Tasks home's two lists", () => {
  const t = (name: string, o: Partial<WorkerType> = {}) => makeType({ name, phase: "qualified", qualifying: false, practice: undefined, waiting: 0, ...o });
  const names = (l: WorkerType[]) => l.map((x) => x.name);

  it("work to do now is ready; a type held with nothing now is later; a finished starter is in neither", () => {
    const { ready, later } = homeLists(
      [
        t("books", { waiting: 3 }),
        t("photos"),
        t("bird", { starter: true }),
        t("bird-again", { starter: true, phase: "practicing" }),
        t("chat", { standing: true }),
        t("words", { phase: "qualifying" }),
        t("scan", { app: "acme/scan" }),
        t("later-locked", { locked: { type: "words" } }),
      ],
      { here: "strut/tasks" },
    );
    assert.deepEqual(names(ready), ["books", "bird-again", "chat", "words", "scan", "later-locked"]);
    assert.deepEqual(names(later), ["photos"]);
  });

  it("the one in hand is ready, even with nothing else waiting; a starter with work waiting stays", () => {
    const { ready, later } = homeLists([t("photos"), t("bird", { starter: true, waiting: 2 })], { here: "strut/tasks", holding: "photos" });
    assert.deepEqual(names(ready), ["photos", "bird"]);
    assert.deepEqual(later, []);
  });
});

