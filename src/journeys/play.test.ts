import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recording } from "../browser/walkthrough.js";
import type { ShotSink } from "../browser/shot.js";
import { PERSONAS, parseJourney } from "./journey.js";
import { playJourney, type JourneyDriver, type JourneyModel, type PlayDeps } from "./play.js";
import { playInto } from "./result.js";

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

const model = (o: { holds?: boolean } = {}): JourneyModel & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    judge: async (q) => (asked.push(`judge ${q.sentence}`), { value: { holds: o.holds ?? true, why: o.holds === false ? "it says Sent, not received" : "yes" }, cost: 0.01 }),
  };
};

const journey = (steps: string) => parseJourney(`claim: A person sends a photo\nsteps:\n${steps}`, "send");

describe("playing a journey", () => {
  it("passes: every step in order, a frame after each, as the journey's persona", async () => {
    const f = fakeDriver(SCREENS, "home");
    const d = deps(f.driver);
    const out = await playJourney(journey("  - open: home\n  - tap: Start\n  - shoot: 2\n  - tap: Done\n  - expect: { text: [Sent] }\n  - back: host\n  - check: { workflow: count, expect: { total: 3 } }\n"), d);
    assert.deepEqual(out, { pass: true, notJudged: [], cost: 0 });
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

  it("a tap that finds nothing fails, in full mode too: no model guesses what the step meant", async () => {
    const steps = "  - open: home\n  - tap: Go\n  - tap: Done\n";
    const want = { step: 2, verb: "tap", expected: "tap: Go", seen: 'nothing to tap that says "Go"' };
    const free = await playJourney(journey(steps), deps(fakeDriver(SCREENS, "home").driver));
    assert.deepEqual(free.failed, want);
    const m = model();
    const full = await playJourney(journey(steps), deps(fakeDriver(SCREENS, "home").driver, { mode: "full", model: m }));
    assert.deepEqual(full.failed, want);
    assert.deepEqual(m.asked, [], "the model was never asked");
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

  it("a check compares the copy's answer by path, and says what it saw", async () => {
    const out = await playJourney(journey("  - check: { step: task/report, expect: { total: 4, missing: 1 } }\n"), deps(fakeDriver(SCREENS, "home").driver));
    assert.deepEqual(out.failed, { step: 1, verb: "check", expected: "total = 4; missing = 1", seen: "total = 3; missing = nothing" });
  });

  it("switching persona: each `as` goes to the driver, a second session of one person too", async () => {
    const f = fakeDriver(SCREENS, "home");
    await playJourney(journey("  - as: reviewer\n  - as: worker@2\n"), deps(f.driver));
    assert.deepEqual(f.did, ["as worker (journey-worker)", "as reviewer (journey-reviewer)", "as worker@2 (journey-worker)"]);
  });

  it("switching to a fresh persona before its first `open` skips frame capture; switching back to an open persona captures a frame", async () => {
    const sessions = new Map<string, { at?: string }>();
    let current = "";
    const did: string[] = [];
    const png = await (await import("sharp")).default({ create: { width: 4, height: 4, channels: 3, background: "#fff" } }).png().toBuffer();
    const requirePage = () => {
      const at = sessions.get(current)?.at;
      if (!at) throw new Error("browser: no page for this run — call browser/open first");
      return at;
    };
    const driver: JourneyDriver = {
      as: async (p) => {
        current = p.name;
        if (!sessions.has(p.name)) sessions.set(p.name, {});
        did.push(`as ${p.name}`);
      },
      open: async (arg) => {
        const app = typeof arg === "string" ? arg : arg.app;
        sessions.get(current)!.at = app;
        did.push(`open ${current}:${app}`);
      },
      tap: async () => void requirePage(),
      fill: async () => void requirePage(),
      press: async () => void requirePage(),
      wait: async (w) => {
        if (typeof w !== "number" && !(typeof w === "object" && w.ms !== undefined && !w.text && !w.selector)) requirePage();
        did.push(`wait ${current}`);
      },
      scroll: async () => void requirePage(),
      back: async () => void requirePage(),
      reload: async () => void requirePage(),
      network: async (m) => void did.push(`network ${current}:${m}`),
      expect: async (e) => {
        const at = requirePage();
        return (e.text ?? []).filter((t) => !SCREENS[at as keyof typeof SCREENS]!.text.includes(t)).map((t) => `"${t}" on screen`);
      },
      hasPage: () => Boolean(sessions.get(current)?.at),
      look: async () => {
        const at = requirePage();
        return { png, text: SCREENS[at as keyof typeof SCREENS]!.text, url: `x?persona=${current}&app=${at}`, app: at };
      },
    };

    const j = journey(
      [
        "  - open: home",
        "  - as: reviewer",
        "  - network: slow",
        "  - wait: 1",
        "  - check: { step: task/report, expect: { total: 3 } }",
        "  - open: done",
        "  - expect: { text: [Sent] }",
        "  - as: worker",
        "  - expect: { text: [Welcome] }",
      ].join("\n") + "\n",
    );

    const root = await mkdtemp(join(tmpdir(), "strut-play-test-"));
    try {
      const sink: ShotSink = { artifacts: undefined as unknown as ShotSink["artifacts"], runId: "r1", job: { name: "j1", root } };
      const rec = await Recording.start(sink, { title: "multi-persona", url: "app/test" });
      const res = await playInto(rec, j, {
        driver,
        mode: "free",
        check: async () => ({ total: 3 }),
        persona: (n) => (PERSONAS as Record<string, { actor: string; invited: boolean }>)[n],
      });
      assert.equal(res.pass, true, JSON.stringify(res.failed));
      assert.deepEqual(did, ["as worker", "open worker:home", "as reviewer", "network reviewer:slow", "wait reviewer", "open reviewer:done", "as worker"]);
      assert.deepEqual(
        rec.manifest.frames.map((f) => [f.caption, f.pageUrl]),
        [
          ["open: home", "x?persona=worker&app=home"],
          ["open: done", "x?persona=reviewer&app=done"],
          ['expect: {"text":["Sent"]}', "x?persona=reviewer&app=done"],
          ["as: worker", "x?persona=worker&app=home"],
          ['expect: {"text":["Welcome"]}', "x?persona=worker&app=home"],
        ],
      );
      assert.equal(rec.manifest.status, "done");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a journey with no open page (check-only, or failing before open) finishes cleanly without crashing on frame capture", async () => {
    const noPageDriver = (): JourneyDriver => ({
      as: async () => undefined,
      open: async () => undefined,
      tap: async () => {
        throw new Error("browser: no page for this run — call browser/open first");
      },
      fill: async () => undefined,
      press: async () => undefined,
      wait: async () => undefined,
      scroll: async () => undefined,
      back: async () => undefined,
      reload: async () => undefined,
      network: async () => undefined,
      expect: async () => [],
      hasPage: () => false,
      look: async () => {
        throw new Error("browser: no page for this run — call browser/open first");
      },
    });
    const root = await mkdtemp(join(tmpdir(), "strut-play-nopage-"));
    try {
      const sink: ShotSink = { artifacts: undefined as unknown as ShotSink["artifacts"], runId: "r2", job: { name: "j2", root } };
      const rec1 = await Recording.start(sink, { title: "check-only", url: "app/test" });
      const ok = await playInto(rec1, journey("  - check: { step: task/report, expect: { total: 3 } }\n"), {
        driver: noPageDriver(),
        mode: "free",
        check: async () => ({ total: 3 }),
        persona: (n) => (PERSONAS as Record<string, { actor: string; invited: boolean }>)[n],
      });
      assert.equal(ok.pass, true, JSON.stringify(ok.failed));
      assert.deepEqual(rec1.manifest.frames, []);
      assert.equal(rec1.manifest.status, "done");

      const rec2 = await Recording.start(sink, { title: "tap-before-open", url: "app/test" });
      const bad = await playInto(rec2, journey("  - tap: Start\n"), {
        driver: noPageDriver(),
        mode: "free",
        check: async () => ({}),
        persona: (n) => (PERSONAS as Record<string, { actor: string; invited: boolean }>)[n],
      });
      assert.equal(bad.pass, false);
      assert.deepEqual(bad.failed, { step: 1, verb: "tap", expected: "tap: Start", seen: "browser: no page for this run — call browser/open first" });
      assert.deepEqual(rec2.manifest.frames, []);
      assert.equal(rec2.manifest.status, "stopped");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
