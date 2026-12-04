import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PERSONAS, parseJourney } from "./journey.js";
import { playJourney, type JourneyDriver, type JourneyModel, type PlayDeps } from "./play.js";

/** A driver over a pretend app: a page of words, buttons that change it. */
function fakeDriver(screens: Record<string, { text: string; taps?: Record<string, string> }>, start: string) {
  let at = start;
  const did: string[] = [];
  const driver: JourneyDriver = {
    as: async (p) => void did.push(`as ${p.name} (${p.actor})`),
    open: async (app) => void ((at = app), did.push(`open ${app}`)),
    tap: async (t) => {
      const words = typeof t === "string" ? t : t.text ?? t.selector!;
      const to = screens[at]!.taps?.[words];
      if (!to) throw new Error(`nothing to tap that says "${words}"`);
      at = to;
      did.push(`tap ${words}`);
    },
    fill: async () => undefined,
    press: async () => undefined,
    wait: async () => undefined,
    scroll: async () => undefined,
    back: async (w) => void did.push(`back ${w}`),
    reload: async () => undefined,
    network: async (m) => void did.push(`network ${m}`),
    shoot: async (n) => void did.push(`shoot ${n}`),
    expect: async (e) => (e.text ?? []).filter((t) => !screens[at]!.text.includes(t)).map((t) => `"${t}" on screen`),
    look: async () => ({ png: Buffer.from("png"), text: screens[at]!.text, url: `x?app=${at}`, app: at }),
    tappables: async () => Object.keys(screens[at]!.taps ?? {}).map((w) => ({ selector: w, label: `button "${w}"` })),
  };
  return { driver, did, at: () => at };
}

const SCREENS = {
  home: { text: "Welcome. Start", taps: { Start: "camera", "Begin now": "camera" } },
  camera: { text: "Take a photo. Done", taps: { Done: "done" } },
  done: { text: "Thanks! Sent." },
};

function deps(driver: JourneyDriver, o: Partial<PlayDeps> = {}): PlayDeps & { frames: string[] } {
  const frames: string[] = [];
  return {
    driver,
    mode: "free",
    check: async () => ({ total: 3 }),
    persona: (n) => (PERSONAS as Record<string, { actor: string; invited: boolean }>)[n],
    frame: async (caption, _s, failed) => void frames.push(failed ? `${caption} ✗ ${failed}` : caption),
    frames,
    ...o,
  };
}

const model = (o: { holds?: boolean; pick?: number | null } = {}): JourneyModel & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    judge: async (q) => (asked.push(`judge ${q.sentence}`), { value: { holds: o.holds ?? true, why: o.holds === false ? "it says Sent, not received" : "yes" }, cost: 0.01 }),
    pick: async (q) => (asked.push(`pick ${q.meant}`), { value: { index: o.pick === undefined ? 0 : o.pick, why: "it starts the same thing" }, cost: 0.02 }),
  };
};

const journey = (steps: string) => parseJourney(`claim: A person sends a photo\nsteps:\n${steps}`, "send");

describe("playing a journey", () => {
  it("passes: every step in order, a frame after each, as the journey's persona", async () => {
    const f = fakeDriver(SCREENS, "home");
    const d = deps(f.driver);
    const out = await playJourney(journey("  - open: home\n  - tap: Start\n  - shoot: 2\n  - tap: Done\n  - expect: { text: [Sent] }\n  - back: host\n  - check: { workflow: count, expect: { total: 3 } }\n"), d);
    assert.deepEqual(out, { pass: true, healed: [], notJudged: [], cost: 0 });
    assert.deepEqual(f.did, ["as worker (journey-worker)", "open home", "tap Start", "shoot 2", "tap Done", "back host"]);
    assert.equal(d.frames.length, 7);
  });

  it("fails at the first step that does not hold, says what it expected and saw, and runs nothing after", async () => {
    const f = fakeDriver(SCREENS, "home");
    const d = deps(f.driver);
    const out = await playJourney(journey("  - open: home\n  - tap: Start\n  - expect: { text: [Thanks] }\n  - tap: Done\n"), d);
    assert.equal(out.pass, false);
    assert.deepEqual(out.failed, { step: 3, verb: "expect", expected: '"Thanks" on screen', seen: "camera: Take a photo. Done" });
    assert.ok(!f.did.includes("tap Done"));
    assert.match(d.frames.at(-1)!, /✗ "Thanks" on screen/);
  });

  it("a tap that finds nothing fails in free mode; full mode asks the model, goes on, and lists the step as healed without changing the file", async () => {
    const steps = "  - open: home\n  - tap: Go\n  - tap: Done\n";
    const free = await playJourney(journey(steps), deps(fakeDriver(SCREENS, "home").driver));
    assert.deepEqual(free.failed, { step: 2, verb: "tap", expected: "tap: Go", seen: 'nothing to tap that says "Go"' });
    const m = model({ pick: 1 });
    const full = await playJourney(journey(steps), deps(fakeDriver(SCREENS, "home").driver, { mode: "full", model: m }));
    assert.equal(full.pass, true);
    assert.deepEqual(full.healed, [{ step: 2, suggested: 'tap: { selector: "Begin now" }', why: "it starts the same thing" }]);
    assert.equal(full.cost, 0.02);
    const none = await playJourney(journey(steps), deps(fakeDriver(SCREENS, "home").driver, { mode: "full", model: model({ pick: null }) }));
    assert.match(none.failed!.seen, /model found nothing/);
  });

  it("judge: not judged in free mode, a model's verdict in full mode", async () => {
    const steps = "  - open: done\n  - judge: The person is told the photo was received\n  - expect: { text: [Sent] }\n";
    const free = await playJourney(journey(steps), deps(fakeDriver(SCREENS, "home").driver));
    assert.deepEqual([free.pass, free.notJudged], [true, [2]]);
    const yes = await playJourney(journey(steps), deps(fakeDriver(SCREENS, "home").driver, { mode: "full", model: model() }));
    assert.deepEqual([yes.pass, yes.cost], [true, 0.01]);
    const no = await playJourney(journey(steps), deps(fakeDriver(SCREENS, "home").driver, { mode: "full", model: model({ holds: false }) }));
    assert.deepEqual(no.failed, { step: 2, verb: "judge", expected: "The person is told the photo was received", seen: "it says Sent, not received" });
  });

  it("an `ai` step needs a full run; in one, the model picks what to tap", async () => {
    const steps = "  - open: home\n  - ai: the button that starts\n  - expect: { text: [Take a photo] }\n";
    const free = await playJourney(journey(steps), deps(fakeDriver(SCREENS, "home").driver));
    assert.match(free.failed!.seen, /needs a full run/);
    const full = await playJourney(journey(steps), deps(fakeDriver(SCREENS, "home").driver, { mode: "full", model: model() }));
    assert.equal(full.pass, true);
  });

  it("a check compares the copy's answer by path, and says what it saw", async () => {
    const out = await playJourney(journey("  - check: { step: task/report, expect: { total: 4, missing: 1 } }\n"), deps(fakeDriver(SCREENS, "home").driver));
    assert.deepEqual(out.failed, { step: 1, verb: "check", expected: "total = 4; missing = 1", seen: "total = 3; missing = nothing" });
  });

  it("switching persona: each `as` goes to the driver, a second session of one person too", async () => {
    const f = fakeDriver(SCREENS, "home");
    await playJourney(journey("  - as: reviewer\n  - as: worker@2\n"), deps(f.driver));
    assert.deepEqual(f.did, ["as worker (journey-worker)", "as reviewer (journey-reviewer)", "as worker@2 (journey-worker)"]);
  });
});
