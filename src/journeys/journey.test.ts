import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JourneyError, atPath, fixturesOf, parseJourney, stepLabel } from "./journey.js";
import { hostFakesScript } from "./fakes.js";

/** The plan's example journey, as a person writes one. */
const E2E = `
claim: A worker scans a book from Tasks, a reviewer sends one page back, the worker retakes it, and is paid
layer: e2e
as: new-worker
viewport: phone
seed:
  task_types: [book-scan-page]
fakes:
  camera: [fixtures/cover.jpg, fixtures/page-1.jpg]
steps:
  - open: strut/tasks
  - tap: Scan book
  - expect: { app: book-scanner, text: [My books] }
  - fill: { label: Title, value: "Test Book" }
  - shoot: 2
  - back
  - reload
  - network: offline
  - as: reviewer
  - open: { app: stakwork/workers/workers, input: { view: books } }
  - tap: { text: Send back, near: "Page 2" }
  - as: worker@2
  - judge: The worker is told the retake was received
  - check: { step: task/report, expect: { "types.book-scan-page.spentSats": 150 } }
`;

describe("journey files", () => {
  it("reads the plan's journey: every verb, its argument, the apps it opens, its fixtures", () => {
    const j = parseJourney(E2E, "e2e-scan");
    assert.equal(j.name, "e2e-scan");
    assert.equal(j.layer, "e2e");
    assert.deepEqual(j.apps, ["strut/tasks", "book-scanner", "stakwork/workers/workers"]);
    assert.deepEqual(j.steps.map((s) => s.verb), ["open", "tap", "expect", "fill", "shoot", "back", "reload", "network", "as", "open", "tap", "as", "judge", "check"]);
    assert.deepEqual(j.steps[5], { verb: "back", arg: null, index: 5 });
    assert.equal(stepLabel(j.steps[1]!), "tap: Scan book");
    assert.deepEqual(fixturesOf(j), ["fixtures/cover.jpg", "fixtures/page-1.jpg"]);
  });

  it("defaults: an app journey, as a worker, on a phone", () => {
    const j = parseJourney("claim: It opens\nsteps:\n  - open: hello\n", "home");
    assert.deepEqual([j.layer, j.as, j.viewport], ["app", "worker", "phone"]);
  });

  it("names every problem at once: unknown verbs and keys, a bad argument, two verbs in a step, an unknown persona", () => {
    const bad = `claim: x
as: nobody
steps:
  - teleport: home
  - tap: { text: Go, colour: red }
  - shoot: zero
  - { tap: A, fill: { label: B, value: c } }
  - as: ghost
  - fill: { value: x }
  - open
  - ai: the button that starts
`;
    try {
      parseJourney(bad, "bad");
      assert.fail("should not parse");
    } catch (err) {
      assert.ok(err instanceof JourneyError);
      const all = err.problems.join("\n");
      for (const want of [/step 1: unknown verb "teleport"/, /step 8: unknown verb "ai"/, /step 2: tap:/, /step 3: shoot:/, /step 4: a step is ONE verb/, /step 5: no persona "ghost"/, /step 6: fill: .*names its field/, /step 7: "open" needs an argument/, /as: no persona "nobody"/]) {
        assert.match(all, want);
      }
    }
    assert.throws(() => parseJourney("steps: [{ open: a }]", "x"), /claim/);
    assert.throws(() => parseJourney("claim: x\nsteps: [", "x"), /not YAML/);
    assert.throws(() => parseJourney("claim: x\nsteps: []\nextra: 1\n", "x"), JourneyError);
  });

  it("an app's own personas are known", () => {
    assert.throws(() => parseJourney("claim: x\nsteps:\n  - as: librarian\n", "x"), /librarian/);
    assert.equal(parseJourney("claim: x\nsteps:\n  - as: librarian\n", "x", { personas: ["librarian"] }).steps[0]!.arg, "librarian");
  });

  it("a dot path reads objects, keys with dots and lists by name", () => {
    const report = { types: [{ type: "book-scan-page", spentSats: 150 }], "a.b": { c: 1 } };
    assert.equal(atPath(report, "types.book-scan-page.spentSats"), 150);
    assert.equal(atPath(report, "types.0.spentSats"), 150);
    assert.equal(atPath(report, "a.b.c"), 1);
    assert.equal(atPath(report, "types.other.spentSats"), undefined);
  });

  it("the host's fakes are a script the page can run", () => {
    for (const fakes of [undefined, { camera: "deny" as const }, { camera: ["a.jpg"], wallet: { balance: 10 }, location: { latitude: 1, longitude: 2 } }]) {
      const script = hostFakesScript(fakes);
      assert.doesNotThrow(() => new Function(script), script.slice(0, 200));
    }
    assert.match(hostFakesScript({ camera: "deny" }), /"camera":"deny"/);
  });
});
