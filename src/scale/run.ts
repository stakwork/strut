/**
 * THE SCALE RUN (plans/scale-tests.md item 6): many test people on a box
 * at once, its journeys' phones live on a wall, the box's pulse every
 * second, and the walls it hit. What `app/scale` is thin over.
 *
 * 1. PLAN, over the admin's peer link: each journey's app must be in the
 *    target's public view, and every persona it plays a visitor (test
 *    people are visitors only: `admin` and `reviewer` are the box's own
 *    people, `MEMBER_PERSONAS`), each refusal named up front. Its
 *    recording: the newest `calls.json` of the app's live version that the
 *    replay takes — kept by the target beside its newest play, or kept here
 *    from an earlier run on the same target — else its phone plays it on
 *    the target first. `estimate` stops here and says what would run.
 * 2. A TEST on the target (`POST /tests` over the link, no address: it
 *    takes the address this process reaches it from, as every request of
 *    the run does), deleted in a `finally` unless `keep`.
 * 3. Each tile's PHONE (./phone.ts) plays its journey again and again
 *    while its COPIES (./replay.ts, the test's token) replay the recording,
 *    each play as new people, started across the `ramp`, until the `hold`
 *    ends — or the `goal` is clearly broken (./walls.ts `goalWatch`). Each
 *    start and each repeat is JITTERED (`copyStart`, `jittered`): real
 *    people do not arrive on a clock, and copies in lockstep would hit the
 *    box in bursts nobody makes.
 * 4. The PULSE (`GET /health/pulse?since=`) read every second over the
 *    link, and for `coolMs` after the load, so memory that does not come
 *    back down is seen.
 * 5. WALLS (./walls.ts): the moments the numbers turned, lined up with the
 *    pulse and the slowest calls.
 *
 * Every request leaves from this strut's Node process: the phones' pages
 * (the browser's requests are answered here, ./phone.ts `targetFetch`),
 * the replays, the pulse reads and the test calls — one address, which the
 * test's pass holds to.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import type { HttpCapability } from "../capabilities.js";
import type { PeersCapability } from "../peers.js";
import { CallRecorder, type JourneyCalls } from "../journeys/calls.js";
import { parseJourney, personaName, withSelf, type Journey } from "../journeys/journey.js";
import { SCALE_PAGES_MAX } from "../browser/service.js";
import { TEST_MINUTES_MAX } from "../tests.js";
import { createReplay, percentile, type BlobReader, type CallEnded } from "./replay.js";
import { personasUsed, playPhone, type PhoneBrowser } from "./phone.js";
import { appFile, deleteTest, liveVersion, newestRecording, publicApps, reachTarget, readPulse, startTest, type Target } from "./target.js";
import { findWalls, goalWatch, kindOf, recentWindow, secondsOf, WINDOW_S, type Ended, type Goal, type Placed, type PulsePoint, type Wall } from "./walls.js";
import type { PulseSample } from "../pulse.js";
import { SCALE_COPIES_MAX, SCALE_JOURNEYS_MAX, type LiveWall, type ScaleWalls } from "./live.js";
export { SCALE_COPIES_MAX, SCALE_JOURNEYS_MAX };

/** The personas that are the box's own people, never a visitor: a journey
 *  that plays as one is refused (test people are visitors only). */
export const MEMBER_PERSONAS: ReadonlySet<string> = new Set(["admin", "reviewer"]);
/** Minutes a test lasts beyond the ramp and the hold: the recordings, the cool-down, the cleanup. */
export const TEST_SLACK_MIN = 15;
/** After the load stops, the pulse is read this long more. */
export const COOL_MS = 30_000;
/** The pulse's seconds before the load kept: memory's starting point. */
const BEFORE_MS = 15_000;
/** Clocks further apart than this are set side by side from the pulse's newest second. */
const CLOCK_SKEW_MS = 5_000;
/** A play of a journey that kept no calls' timing takes this long, for an estimate. */
const PLAY_MS_GUESS = 30_000;
/** A copy's next play starts this share of its pace earlier or later, at random. */
export const PACE_JITTER = 0.1;
/** The phones start within this long of the load (and within the ramp), at random. */
export const PHONE_SPREAD_MS = 5_000;

/** When copy `k` of `n` starts, ms into the load: at a random point in its
 *  own slot of the ramp, so the copies stay spread across it and no two
 *  journeys' copies start together. */
export function copyStart(k: number, n: number, rampMs: number, rand: () => number = Math.random): number {
  const slot = rampMs / Math.max(1, n);
  return slot * (k + rand());
}

/** `ms`, up to `PACE_JITTER` of it earlier or later, at random. */
export function jittered(ms: number, rand: () => number = Math.random): number {
  return ms * (1 + PACE_JITTER * (2 * rand() - 1));
}

export interface ScaleJourney {
  app: string;
  journey: string;
  copies: number;
}

export interface ScaleInput {
  /** The peer link to the box under test (an admin's own). */
  peer: string;
  journeys: ScaleJourney[];
  /** Seconds the copies' starts are spread over. */
  ramp: number;
  /** Seconds the full load holds after the ramp. */
  hold: number;
  goal?: Goal;
  /** Keep the test (and its people) after the run. */
  keep?: boolean;
  /** Say what would run, start nothing. */
  estimate?: boolean;
}

/** Where a tile's recording comes from. */
export type RecordingFrom = "target" | "kept" | "played";

export interface ScaleEstimate {
  estimate: true;
  peer: string;
  target: string;
  /** People at once at the full load: each tile's phone and copies, a person per persona. */
  people: number;
  journeys: Array<{
    app: string;
    journey: string;
    version: string;
    copies: number;
    people: number;
    /** `target`: the target's newest play; `kept`: one recorded here on it before; `played`: the phone plays it first. */
    recording: RecordingFrom;
    /** Plays over the run, guessed from the recording's length. */
    plays: number;
    /** Dollars one play's model calls cost, from the journey's last play; absent when none counted them. */
    costPerPlay?: number;
  }>;
  /** Dollars the apps' model calls would cost the target: plays × cost per play, where known. */
  cost: { usd: number; unknown: string[] };
  ramp: number;
  hold: number;
  /** How long the test would last. */
  minutes: number;
}

export interface ScaleJourneyResult {
  app: string;
  journey: string;
  version: string;
  recording: RecordingFrom;
  /** Test people who played it (its phone's and its copies'). */
  people: number;
  plays: number;
  calls: number;
  p50: number;
  p95: number;
  errors: Record<string, number>;
  phone?: { plays: number; failed: number; lastFailure?: string };
  /** Why the tile stopped before the load (its recording could not be made). */
  failed?: string;
}

export interface ScaleResult {
  /** The goal held for the whole run (no goal: no errors). */
  held: boolean;
  /** Why it stopped early: the goal clearly broken. */
  stopped?: string;
  /** The most test people at once. */
  peak: number;
  journeys: ScaleJourneyResult[];
  walls: Wall[];
  /** The run's seconds: people, calls, p95, errors, and the target's pulse. */
  pulse: PulsePoint[];
  /** Dollars the apps' model calls cost the target: plays × the journey's
   *  last play's cost, where known. */
  cost: { usd: number; unknown: string[] };
  test: { id: string; kept?: true; deleted?: true; error?: string };
  /** The wall, as a job hands it on: `{ kind: "app", app: "strut/scale", input: { run } }`. */
  wall: ScaleWall;
  /** The wall as the run's deliverable (artifact-refs.ts), so a job's card
   *  keeps it once the run has ended. */
  artifacts: Array<ScaleWall & { id: string; title: string }>;
}

export interface ScaleWall {
  kind: "app";
  app: string;
  input: { run: string };
}

/** What a job's card calls the wall. */
export const WALL_TITLE = "Scale run";

/** A journey a scale run refuses, and why. */
export class ScaleRefused extends Error {
  constructor(readonly problems: string[]) {
    super(`not run: ${problems.join("; ")}`);
    this.name = "ScaleRefused";
  }
}

export interface ScaleDeps {
  /** The peers this run's principal reaches. */
  peers: PeersCapability;
  http: HttpCapability;
  /** The phones' browser; absent, only copies replay (and a journey with no recording is refused). */
  phones?: PhoneBrowser;
  walls: ScaleWalls;
  /** This run's id: the wall's key. */
  run: string;
  /** Where recordings made on a target are kept for the next run. */
  dataDir: string;
  /** The wall app's name, for `wall`. */
  wallApp: string;
  log?: (line: string) => void;
  /** The run is being cancelled (`ctx.control`): the load stops, the test
   *  is still deleted, and `checkpoint` then ends the step as cancelled. */
  cancelled?: () => boolean;
  checkpoint?: () => Promise<void>;
  /** Told the wall once the run has started (the test is up and the wall
   *  readable): createScale puts it on the run's job's card. */
  onWall?(wall: ScaleWall): void;
  /** Tests shorten these. */
  timing?: { tickMs?: number; coolMs?: number; windowS?: number; brokenS?: number; deleteTriesMs?: number };
  /** The jitter's random numbers in [0, 1); tests fix them. */
  rand?: () => number;
}

interface Tile {
  i: number;
  app: string;
  journey: string;
  copies: number;
  version: string;
  j: Journey;
  text: string;
  personas: number;
  recording?: { calls: JourneyCalls; blob: BlobReader; from: RecordingFrom };
  costPerPlay?: number;
}

/** Why the replay does not take a recording as new visitors of this
 *  target, or undefined when it does: of the live version, every call a
 *  visitor's (`public`), and nothing untraced unless it was recorded on the
 *  target itself. */
export function notReplayable(rec: JourneyCalls | undefined, version: string, base: string): string | undefined {
  if (!rec) return "none kept";
  if (!rec.calls.length) return "it made no calls";
  if (rec.version !== version) return `it is of ${rec.version ?? "an unknown version"}, not ${version}`;
  if (rec.calls.some((c) => !c.public)) return "it was played as a member, not a visitor";
  const onTarget = !!rec.recordedOn && rec.recordedOn !== "copy" && sameOrigin(rec.recordedOn, base);
  if (rec.untraced && !onTarget) return "it carries values nothing traces, recorded elsewhere";
  return undefined;
}

/** Where a recording made on `base` is kept here. */
function keptDir(dataDir: string, base: string, app: string, version: string, journey: string): string {
  return join(dataDir, "scale", "recordings", encodeURIComponent(new URL(base).host), ...app.split("/").map(encodeURIComponent), encodeURIComponent(version), encodeURIComponent(journey));
}

async function readKept(dir: string): Promise<{ calls: JourneyCalls; blob: BlobReader } | undefined> {
  try {
    const calls = JSON.parse(await readFile(join(dir, "calls.json"), "utf8")) as JourneyCalls;
    return { calls, blob: (name) => readFile(join(dir, name.replace(/[\\/]/g, "_")), "utf8") };
  } catch {
    return undefined;
  }
}

/** The journeys checked and their recordings found: every refusal at once. */
async function plan(t: Target, input: ScaleInput, deps: Pick<ScaleDeps, "phones" | "dataDir">): Promise<Tile[]> {
  const problems: string[] = [];
  if (!input.journeys.length) problems.push("no journeys");
  if (input.journeys.length > SCALE_JOURNEYS_MAX) problems.push(`${input.journeys.length} journeys: the wall shows at most ${SCALE_JOURNEYS_MAX}`);
  for (const s of input.journeys) if (s.copies > SCALE_COPIES_MAX || s.copies < 0) problems.push(`${s.app}/${s.journey}: ${s.copies} copies, at most ${SCALE_COPIES_MAX}`);
  if (problems.length) throw new ScaleRefused(problems);
  const listed = await publicApps(t);
  const versions = new Map<string, Promise<string>>();
  const versionOf = (app: string) => {
    let v = versions.get(app);
    if (!v) versions.set(app, (v = liveVersion(t, app)));
    return v;
  };
  const tiles = await Promise.all(
    input.journeys.map(async (s, i): Promise<Tile | undefined> => {
      const name = `${s.app}/${s.journey}`;
      if (!listed.has(s.app)) return void problems.push(`${s.app} is not in ${t.peer}'s public view: test people are visitors, who open only its apps`);
      const version = await versionOf(s.app).catch((err: unknown) => void problems.push(`${s.app}: ${err instanceof Error ? err.message : String(err)}`));
      if (!version) return;
      const file = await appFile(t, s.app, version, `journeys/${s.journey}.yaml`);
      if (!file) return void problems.push(`${s.app}@${version} has no journey ${s.journey}`);
      const text = Buffer.from(file).toString("utf8");
      const personasFile = await appFile(t, s.app, version, "journeys/personas.yaml").catch(() => null);
      const extra = personasFile ? Object.keys((yaml.load(Buffer.from(personasFile).toString("utf8")) as Record<string, unknown> | null) ?? {}) : [];
      let j: Journey;
      try {
        j = parseJourney(text, s.journey, { personas: extra });
      } catch (err) {
        return void problems.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
      j = withSelf(j, s.app);
      const members = [...new Set(personasUsed(j).map(personaName).filter((p) => MEMBER_PERSONAS.has(p)))];
      if (members.length) return void problems.push(`${name} plays as ${members.join(" and ")}: test people are visitors, never members`);
      const others = j.apps.filter((a) => a !== s.app && !listed.has(a));
      if (others.length) return void problems.push(`${name} opens ${others.join(", ")}, not in ${t.peer}'s public view`);
      const kept = await readKept(keptDir(deps.dataDir, t.base, s.app, version, s.journey));
      const there = await newestRecording(t, s.app, s.journey).catch(() => null);
      const costPerPlay = there?.calls.cost ?? kept?.calls.cost;
      const tile: Tile = { i, app: s.app, journey: s.journey, copies: s.copies, version, j, text, personas: new Set(personasUsed(j).map(personaName)).size, ...(costPerPlay !== undefined ? { costPerPlay } : {}) };
      // The newest the replay takes: the target's newest play, else one recorded here on it before.
      for (const [rec, from] of [
        [there ?? undefined, "target"],
        [kept, "kept"],
      ] as const) {
        if (rec && !notReplayable(rec.calls, version, t.base)) {
          tile.recording = { calls: rec.calls, blob: (n) => rec.blob(n), from };
          break;
        }
      }
      if (!tile.recording && !deps.phones) return void problems.push(`${name} has no recording to replay (${notReplayable(there?.calls, version, t.base)}), and no browser here plays it first`);
      return tile;
    }),
  );
  // A phone is a page per persona it plays as, and scale pages have their own cap.
  const pages = deps.phones ? tiles.reduce((n, x) => n + (x ? personasUsed(x.j).length : 0), 0) : 0;
  if (pages > SCALE_PAGES_MAX) problems.push(`the phones need ${pages} pages (one per persona a journey plays as), at most ${SCALE_PAGES_MAX}`);
  if (problems.length) throw new ScaleRefused(problems);
  return tiles as Tile[];
}

/** How long a recording takes to play, ms. */
function playMs(rec: JourneyCalls | undefined): number {
  if (!rec?.calls.length) return PLAY_MS_GUESS;
  return Math.max(1000, ...rec.calls.map((c) => c.t + c.ms));
}

function testMinutes(input: ScaleInput): number {
  return Math.min(TEST_MINUTES_MAX, Math.ceil((input.ramp + input.hold) / 60) + TEST_SLACK_MIN);
}

function estimateOf(t: Target, input: ScaleInput, tiles: Tile[]): ScaleEstimate {
  const seconds = input.hold + input.ramp / 2;
  const journeys = tiles.map((x) => {
    const plays = Math.ceil(((x.copies + 1) * seconds * 1000) / playMs(x.recording?.calls));
    return {
      app: x.app,
      journey: x.journey,
      version: x.version,
      copies: x.copies,
      people: (x.copies + 1) * x.personas,
      recording: x.recording?.from ?? ("played" as const),
      plays,
      ...(x.costPerPlay !== undefined ? { costPerPlay: x.costPerPlay } : {}),
    };
  });
  return {
    estimate: true,
    peer: t.peer,
    target: t.base,
    people: journeys.reduce((n, x) => n + x.people, 0),
    journeys,
    cost: costOf(journeys),
    ramp: input.ramp,
    hold: input.hold,
    minutes: testMinutes(input),
  };
}

function costOf(rows: ReadonlyArray<{ app: string; journey: string; plays: number; costPerPlay?: number }>): { usd: number; unknown: string[] } {
  let usd = 0;
  const unknown: string[] = [];
  for (const r of rows) {
    if (r.costPerPlay === undefined) unknown.push(`${r.app}/${r.journey}`);
    else usd += r.plays * r.costPerPlay;
  }
  return { usd: Math.round(usd * 10_000) / 10_000, unknown };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The scale run, or (with `estimate`) what it would run. */
export async function runScale(input: ScaleInput, deps: ScaleDeps): Promise<ScaleResult | ScaleEstimate> {
  const log = deps.log ?? (() => {});
  const t = await reachTarget(deps.peers, input.peer);
  const tiles = await plan(t, input, deps);
  if (input.estimate) return estimateOf(t, input, tiles);

  const test = await startTest(t, testMinutes(input));
  log(`[scale] test ${test.id} on ${t.peer} (${t.base}) until ${test.until}${test.address ? `, from ${test.address}` : ""}`);
  const live = deps.walls.open(deps.run, {
    tiles: tiles.map((x) => ({ app: x.app, journey: x.journey })),
    ramp: input.ramp,
    hold: input.hold,
    ...(input.goal ? { goal: input.goal } : {}),
  });
  const wall: ScaleWall = { kind: "app", app: deps.wallApp, input: { run: deps.run } };
  try {
    deps.onWall?.(wall);
  } catch {
    // The card is a courtesy: the run goes on without it.
  }
  let out: Omit<ScaleResult, "test" | "wall" | "artifacts"> | undefined;
  let testOut: ScaleResult["test"] = { id: test.id };
  try {
    out = await load(t, test.token, input, tiles, deps, live);
  } finally {
    if (input.keep) testOut = { id: test.id, kept: true };
    else {
      try {
        await deleteTest(t, test.id, deps.timing?.deleteTriesMs);
        testOut = { id: test.id, deleted: true };
        log(`[scale] test ${test.id} deleted`);
      } catch (err) {
        testOut = { id: test.id, error: message(err) };
        log(`[scale] test ${test.id} NOT deleted: ${message(err)}`);
      }
    }
    live.end({ held: out?.held ?? false, ...(out?.stopped ? { stopped: out.stopped } : out ? {} : { stopped: "the run failed" }), walls: out?.walls ?? [] });
  }
  if (deps.cancelled?.()) await deps.checkpoint?.();
  return { ...out, test: testOut, wall, artifacts: [{ id: "wall", title: WALL_TITLE, ...wall }] };
}

/** The load itself: recordings first, then phones and copies across the ramp and the hold. */
async function load(t: Target, token: string, input: ScaleInput, tiles: Tile[], deps: ScaleDeps, live: LiveWall): Promise<Omit<ScaleResult, "test" | "wall" | "artifacts">> {
  const tickMs = deps.timing?.tickMs ?? 1000;
  const rand = deps.rand ?? Math.random;
  const coolMs = deps.timing?.coolMs ?? COOL_MS;
  const calls: Ended[] = [];
  const byTile: Ended[][] = tiles.map(() => []);
  const spans: Array<{ from: number; to: number }> = [];
  const people = tiles.map(() => 0);
  const plays = tiles.map(() => 0);
  const phoneOf = tiles.map(() => ({ plays: 0, failed: 0, lastFailure: undefined as string | undefined }));
  const failedOf: Array<string | undefined> = tiles.map(() => undefined);
  let active = 0;
  const start = Date.now();

  // ── The pulse, every tick, from before the load to after the cool-down.
  const pulse: Placed[] = [];
  let lastAt: number | undefined;
  let offset: number | undefined;
  let reading = true;
  const reader = (async () => {
    while (reading) {
      const asked = Date.now();
      const got = await readPulse(t, lastAt).catch(() => []);
      if (got.length) {
        // The target's clock placed on this one's: the same, unless they
        // are clearly apart (its newest second ended a moment ago).
        const skew = asked - got[got.length - 1]!.at;
        offset ??= Math.abs(skew) > CLOCK_SKEW_MS ? skew - 500 : 0;
        for (const s of got) if (s.at + offset > start - BEFORE_MS) pulse.push({ at: s.at + offset, sample: s });
        lastAt = got[got.length - 1]!.at;
      }
      await sleep(tickMs - (Date.now() - asked));
    }
  })();

  // Each call as it ends: the run's list, its tile's, and the tile's live numbers.
  const windowS = deps.timing?.windowS ?? WINDOW_S;
  const tileRecent = tiles.map(() => recentWindow(windowS));
  const tileErrors: Array<Record<string, number>> = tiles.map(() => ({}));
  const add = (x: Tile, c: Ended) => {
    calls.push(c);
    byTile[x.i]!.push(c);
    tileRecent[x.i]!.add(c);
    const kind = kindOf(c);
    if (kind) tileErrors[x.i]![kind] = (tileErrors[x.i]![kind] ?? 0) + 1;
  };
  const tell = (x: Tile) => (c: Omit<CallEnded, "copy">) =>
    add(x, { app: x.app, journey: x.journey, type: c.type ?? "sign-up", sent: c.sent, ms: c.ms, end: c.end, ...(c.refused ? { refused: c.refused } : {}), ...(c.error ? { error: c.error } : {}) });
  const photosOf = new Map<number, Promise<string[]>>();
  const tmp = await mkdtemp(join(tmpdir(), "strut-scale-"));
  const photos = (x: Tile) => {
    let p = photosOf.get(x.i);
    if (!p) {
      p = (async () => {
        const camera = Array.isArray(x.j.fakes?.camera) ? x.j.fakes.camera : [];
        const out: string[] = [];
        for (const [k, f] of camera.entries()) {
          const bytes = await appFile(t, x.app, x.version, `journeys/${f}`);
          if (!bytes) throw new Error(`the journey's photo ${f} is not in ${x.app}@${x.version}`);
          const at = join(tmp, `${x.i}-${k}-${f.replace(/[\\/]/g, "_")}`);
          await writeFile(at, bytes);
          out.push(at);
        }
        return out;
      })();
      photosOf.set(x.i, p);
    }
    return p;
  };
  const phone = async (x: Tile, recorder?: CallRecorder) => {
    const from = Date.now();
    active += x.personas;
    try {
      return await playPhone({
        browser: deps.phones!,
        http: deps.http,
        key: `scale:${deps.run}/${x.i}`,
        base: t.base,
        testToken: token,
        journey: x.j,
        photos: await photos(x),
        onFrame: (jpeg) => live.frame(x.i, jpeg),
        focus: { focused: () => live.focused(x.i), onFocus: (fn) => live.onFocus(x.i, fn) },
        onCall: tell(x),
        onPerson: () => people[x.i]!++,
        ...(recorder ? { recorder } : {}),
      });
    } finally {
      active -= x.personas;
      for (let k = 0; k < x.personas; k++) spans.push({ from, to: Date.now() });
    }
  };

  try {
    // ── Recordings: a tile with none the replay takes plays it on the target first.
    await Promise.all(
      tiles
        .filter((x) => !x.recording)
        .map(async (x) => {
          live.tile(x.i, { state: "recording" });
          const recorder = new CallRecorder();
          try {
            const r = await phone(x, recorder);
            plays[x.i]!++;
            if (!r.pass) throw new Error(r.failed ? `step ${r.failed.step} (${r.failed.verb}): expected ${r.failed.expected}; saw ${r.failed.seen}` : "it did not hold");
            await recorder.settle();
            const { calls: file, blobs } = recorder.file({ app: x.app, version: x.version, journey: x.journey, known: [x.text], recordedOn: new URL(t.base).origin });
            if (!file.calls.length) throw new Error("its page made no calls to replay");
            const dir = keptDir(deps.dataDir, t.base, x.app, x.version, x.journey);
            await mkdir(dir, { recursive: true });
            for (const [n, text] of Object.entries(blobs)) await writeFile(join(dir, n.replace(/[\\/]/g, "_")), text);
            await writeFile(join(dir, "calls.json"), `${JSON.stringify(file, null, 2)}\n`);
            x.recording = { calls: file, blob: async (n) => blobs[n] ?? Promise.reject(new Error(`no file ${n} in the recording`)), from: "played" };
            live.tile(x.i, { state: "waiting" });
          } catch (err) {
            failedOf[x.i] = `not recorded: ${message(err)}`;
            live.tile(x.i, { state: "failed", note: failedOf[x.i]! });
          }
        }),
    );

    // ── The load: each tile's phone, and its copies across the ramp, until the hold ends or the goal breaks.
    const loadStart = Date.now();
    const endAt = loadStart + (input.ramp + input.hold) * 1000;
    let stopped: string | undefined;
    const going = () => {
      if (!stopped && deps.cancelled?.()) stopped = "cancelled";
      return !stopped && Date.now() < endAt;
    };
    const watch = goalWatch(input.goal, deps.timing?.brokenS ? { brokenS: deps.timing.brokenS } : {});
    const recent = recentWindow(windowS);
    let cursor = calls.length;
    let errorsTotal = calls.filter((c) => c.end !== "ok").length;
    for (const c of calls) recent.add(c);
    const loops: Array<Promise<void>> = [];
    for (const x of tiles) {
      const rec = x.recording;
      if (!rec) continue;
      live.tile(x.i, { state: "playing" });
      const pace = playMs(rec.calls);
      const replay = createReplay({ http: deps.http, target: t.base, testToken: token, onCall: tell(x) });
      if (deps.phones) {
        const phoneAt = loadStart + rand() * Math.min(PHONE_SPREAD_MS, input.ramp * 1000);
        loops.push(
          (async () => {
            await sleep(phoneAt - Date.now());
            while (going()) {
              const began = Date.now();
              const r = await phone(x).catch((err: unknown) => ({ pass: false, failed: { step: 0, verb: "setup", expected: "the phone's page", seen: message(err) } }) as const);
              plays[x.i]!++;
              phoneOf[x.i]!.plays++;
              if (!r.pass) {
                phoneOf[x.i]!.failed++;
                const f = r.failed;
                phoneOf[x.i]!.lastFailure = f ? `step ${f.step} (${f.verb}): expected ${f.expected}; saw ${f.seen}` : "it did not hold";
                // A phone that cannot see what it expects is an error under load.
                add(x, { app: x.app, journey: x.journey, type: "play", sent: began, ms: Date.now() - began, end: "expect", error: phoneOf[x.i]!.lastFailure });
                await sleep(1000);
              }
            }
          })(),
        );
      }
      for (let k = 0; k < x.copies; k++) {
        const startAt = loadStart + copyStart(k, x.copies, input.ramp * 1000, rand);
        loops.push(
          (async () => {
            await sleep(startAt - Date.now());
            while (going()) {
              const began = Date.now();
              active += x.personas;
              try {
                await replay.play(rec.calls, 1, rec.blob);
              } catch (err) {
                add(x, { app: x.app, journey: x.journey, type: "replay", sent: began, ms: Date.now() - began, end: "step", error: message(err) });
              } finally {
                active -= x.personas;
                plays[x.i]!++;
                people[x.i]! += x.personas;
                for (let p = 0; p < x.personas; p++) spans.push({ from: began, to: Date.now() });
              }
              // At about the recorded pace: a play that ended early waits out the rest.
              await sleep(began + jittered(pace, rand) - Date.now());
            }
          })(),
        );
      }
    }

    // ── Each second: the wall's numbers, and the goal. A tick that throws
    // stops the load, and the run fails with it once the loops have ended.
    let second = 0;
    let peak = 0;
    let broke: unknown;
    const ticker = (async () => {
      let done = false;
      void Promise.all(loops).then(() => (done = true));
      while (!done) {
        await sleep(start + (second + 1) * tickMs - Date.now());
        const now = Date.now();
        peak = Math.max(peak, active);
        // The calls that ended since the last tick: each is added as it ends.
        const ended = calls.slice(cursor);
        cursor = calls.length;
        for (const c of ended) recent.add(c);
        errorsTotal += ended.filter((c) => c.end !== "ok").length;
        const ok = ended.filter((c) => c.end === "ok").map((c) => c.ms).sort((a, b) => a - b);
        let p: PulseSample | undefined;
        for (let k = pulse.length - 1; k >= 0 && pulse[k]!.at > now - tickMs; k--) if (pulse[k]!.at <= now) p ??= pulse[k]!.sample;
        live.second({
          t: second,
          people: active,
          calls: ended.length,
          p95: percentile(ok, 95),
          errors: ended.length - ok.length,
          ...(p ? { loop: Math.round(p.loop.p99), heapMb: Math.round(p.memory.heapUsed / 1e6), cpu: Math.round(p.cpu), inFlight: p.http.inFlight, httpP95: Math.round(p.http.p95) } : {}),
        });
        for (const x of tiles) live.tile(x.i, { people: people[x.i]!, p95: tileRecent[x.i]!.p95(now), errors: { ...tileErrors[x.i]! } });
        second++;
        if (!stopped && now >= loadStart) {
          const broken = watch.check({ errors: errorsTotal, p95: recent.p95(now) });
          if (broken) {
            stopped = `stopped early: ${broken}`;
            deps.log?.(`[scale] ${stopped}`);
          }
        }
      }
    })().catch((err: unknown) => {
      broke = err;
      stopped ??= "the run failed";
    });
    await Promise.all(loops);
    await ticker;
    if (broke) throw broke;
    const loadEnd = Date.now();
    for (const x of tiles) if (!failedOf[x.i]) live.tile(x.i, { state: "done" });

    // ── The cool-down: memory coming back down, or not (none for a cancelled run).
    const coolUntil = Date.now() + coolMs;
    while (Date.now() < coolUntil && !deps.cancelled?.()) await sleep(Math.min(tickMs, coolUntil - Date.now()));
    reading = false;
    await reader;
    const end = Date.now();

    const seconds = secondsOf({ start, end, calls, spans, pulse });
    const walls = findWalls({ start, loadEnd, end, calls, seconds, pulse, windowS });
    live.walls(walls);
    const journeys = tiles.map((x): ScaleJourneyResult => {
      const mine = byTile[x.i]!.filter((c) => c.type !== "play");
      const ok = mine.filter((c) => c.end === "ok").map((c) => c.ms).sort((a, b) => a - b);
      const phoneSaid = phoneOf[x.i]!;
      return {
        app: x.app,
        journey: x.journey,
        version: x.version,
        recording: x.recording?.from ?? "played",
        people: people[x.i]!,
        plays: plays[x.i]!,
        calls: mine.length,
        p50: percentile(ok, 50),
        p95: percentile(ok, 95),
        errors: { ...tileErrors[x.i]! },
        ...(deps.phones ? { phone: { plays: phoneSaid.plays, failed: phoneSaid.failed, ...(phoneSaid.lastFailure ? { lastFailure: phoneSaid.lastFailure } : {}) } } : {}),
        ...(failedOf[x.i] ? { failed: failedOf[x.i]! } : {}),
      };
    });
    const loadCalls = calls.filter((c) => c.type !== "play");
    const okAll = loadCalls.filter((c) => c.end === "ok").map((c) => c.ms).sort((a, b) => a - b);
    const errors = calls.filter((c) => c.end !== "ok").length;
    const held = !stopped && !failedOf.some(Boolean) && (input.goal ? percentile(okAll, 95) <= input.goal.p95Ms && errors <= input.goal.errors : errors === 0);
    return {
      held,
      ...(stopped ? { stopped } : {}),
      peak: Math.max(peak, ...seconds.map((s) => s.people)),
      journeys,
      walls,
      pulse: seconds,
      cost: costOf(tiles.map((x) => ({ app: x.app, journey: x.journey, plays: plays[x.i]!, ...(x.costPerPlay !== undefined ? { costPerPlay: x.costPerPlay } : {}) }))),
    };
  } finally {
    reading = false;
    await reader.catch(() => undefined);
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}
