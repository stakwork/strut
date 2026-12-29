/**
 * PLAY a journey (plans/app-journeys.md "How it runs" 3): its steps in
 * order, each through a `JourneyDriver` — strut's app host (./driver.ts) or
 * a plain browser page (./web-driver.ts) — with a frame after each for the
 * walkthrough. Pure over its deps, so the rules are tested without a
 * browser:
 *
 * - The first step that does not hold ends the journey: `failed` says which
 *   step, what it expected and what was seen. Nothing after it runs.
 * - `judge` is the only verb that asks a model, and only in `full` mode.
 *   In `free` mode it is listed under `notJudged` and the journey goes on.
 * - A `tap` finds what it names or fails: a model never guesses what a
 *   step meant, so a journey passes only on what its file says.
 * - A person with sign-in steps (`signIn`) is signed in once per play, the
 *   first time a session of theirs opens; failing to is the step that
 *   switched to them (step 0: the journey's own `as`).
 */
import { atPath, personaName, stepLabel, type Journey, type JourneyStep, type Persona, type StepArg } from "./journey.js";

export type JourneyMode = "free" | "full";

/** What the browser shows now, for a model and a report. */
export interface Looked {
  png: Buffer;
  text: string;
  /** The app the host shows (its name, no version). */
  app?: string;
  url: string;
}

export type TapTarget = string | { text?: string; selector?: string; near?: string; exact?: boolean };

/** What playing a journey needs of the browser. Every method throws on a
 *  step that does not hold, with what it saw in the message. `P` is a
 *  persona as the target knows one: an actor on a throwaway strut
 *  (`Persona`), or how a browser becomes someone (`WebPersona`). */
export interface JourneyDriver<P = Persona> {
  /** Switch to `persona`'s session: the next `open` is theirs. */
  as(persona: P & { name: string }): Promise<void>;
  /** The current person's sign-in steps (`PlayDeps.signIn`) just ran:
   *  keep what signed them in for their other sessions. */
  signedIn?(): Promise<void>;
  /** Open what an `open` step names, as written: an app (`openOf`) or a
   *  path on a link (`webOpenOf`). */
  open(target: StepArg<"open">): Promise<void>;
  tap(t: TapTarget): Promise<void>;
  fill(f: { label?: string; placeholder?: string; selector?: string; value: string }): Promise<void>;
  press(p: string | { key: string; selector?: string }): Promise<void>;
  wait(w: number | string | { text?: string; selector?: string; ms?: number }): Promise<void>;
  scroll(s: "down" | "up" | { selector?: string; dy?: number }): Promise<void>;
  /** `app`: the app's own back arrow. `host`, or bare (null): the
   *  driver's own Back — the host's, or a browser's history. */
  back(where: "app" | "host" | null): Promise<void>;
  reload(): Promise<void>;
  network(mode: "offline" | "slow" | "normal"): Promise<void>;
  /** The fake camera hands over its next `n` photos (taps the host's shutter). */
  shoot?(n: number): Promise<void>;
  /** Put a fixture file in a file field. */
  upload?(u: StepArg<"upload">): Promise<void>;
  /** The expectations not holding once `timeoutMs` ran out (empty: all hold). */
  expect(e: Expectations): Promise<string[]>;
  /** Whether the active persona has an open page to look at. Default true
   *  when omitted (a driver whose session always has a page). */
  hasPage?(): boolean;
  look(): Promise<Looked>;
}

export interface Expectations {
  /** The app the host shows (app journeys). */
  app?: string;
  /** Where the page is (web journeys): a glob, else a substring. */
  url?: string;
  text?: string[];
  no_text?: string[];
  selector?: string[];
  debug?: Record<string, unknown>;
  no_errors?: boolean;
  timeoutMs?: number;
}

/** A model's answer, and what it cost in dollars. */
export interface ModelAnswer<T> {
  value: T;
  cost: number;
}

/** The question a journey asks a model (`judge`), over a screenshot. */
export interface JourneyModel {
  judge(q: { sentence: string; looked: Looked }): Promise<ModelAnswer<{ holds: boolean; why: string }>>;
}

/** On a check's answer: what the check said (a command's output), for a
 *  failure's `seen`. Never read as one of its paths. */
export const CHECK_SAID = Symbol("journey check said");

export interface PlayDeps<P = Persona> {
  driver: JourneyDriver<P>;
  mode: JourneyMode;
  /** Absent: no model here — a `judge` in full mode then fails saying so. */
  model?: JourneyModel;
  /** Answer a `check` — a step or workflow on the throwaway strut, a
   *  command where a web app runs — as a value its `expect` reads by dot path. */
  check(c: StepArg<"check">): Promise<unknown>;
  /** The persona a step names. */
  persona(name: string): P | undefined;
  /** The steps that sign `person` in, if any (a web persona's `sign_in`). */
  signIn?(person: string): readonly JourneyStep[] | undefined;
  /** A step as the driver gets it: its values filled in. Captions and
   *  failures show it as written. */
  resolve?(s: JourneyStep): JourneyStep;
  /** Take the walkthrough's frame of where the page is now. */
  frame(caption: string, step?: JourneyStep, failed?: string): Promise<void>;
  /** Verbs passed over, holding as if they did: a scale run's phone skips
   *  `check` and `judge` (the journeys' claims already say whether the app
   *  works) and keeps `expect`. */
  skip?: ReadonlySet<"check" | "judge">;
}

export interface JourneyFailure {
  /** 1-based, as a person counts the file's steps; 0 before the first. */
  step: number;
  verb: string;
  expected: string;
  seen: string;
}

export interface Played {
  pass: boolean;
  failed?: JourneyFailure;
  /** `judge` steps free mode did not ask a model about. */
  notJudged: number[];
  /** `judge` steps a model was asked about (full mode): a verdict that rests
   *  on one is a model's word (plans/journey-claims.md). */
  judged?: number;
  /** Dollars the journey's own model calls cost (`judge`). */
  cost: number;
}

type Unmet = { expected: string; seen: string } | undefined;

/** Play `j` to its end or its first failure. Never throws for the app's
 *  sake: only the instrument breaking (no browser) escapes. */
export async function playJourney<P>(j: Journey, deps: PlayDeps<P>): Promise<Played> {
  const out: Played = { pass: true, notJudged: [], cost: 0 };
  const signedIn = new Set<string>();
  const canFrame = () => deps.driver.hasPage?.() ?? true;
  const fail = async (at: { step: number; verb: string; label: string; s?: JourneyStep }, expected: string, seen: string) => {
    out.pass = false;
    out.failed = { step: at.step, verb: at.verb, expected, seen };
    if (canFrame()) await deps.frame(at.label, at.s, `${expected} — ${seen}`).catch(() => undefined);
    return out;
  };
  const start = { step: 0, verb: "as", label: `as: ${j.as}` };
  try {
    const unmet = await switchTo(j.as, deps, signedIn, out);
    if (unmet) return await fail(start, unmet.expected, unmet.seen);
  } catch (err) {
    return await fail(start, start.label, errorText(err));
  }
  for (const s of j.steps) {
    const at = { step: s.index + 1, verb: s.verb, label: stepLabel(s), s };
    try {
      const unmet = await playStep(s, deps, out, signedIn);
      if (unmet) return await fail(at, unmet.expected, unmet.seen);
    } catch (err) {
      return await fail(at, at.label, errorText(err));
    }
    if (canFrame()) await deps.frame(at.label, s);
  }
  return out;
}

/** Switch to `as`'s session; the first time one of this person's opens in
 *  this play, sign them in (a frame after each of those steps). */
async function switchTo<P>(as: string, deps: PlayDeps<P>, signedIn: Set<string>, out: Played): Promise<Unmet> {
  const person = personaName(as);
  const p = deps.persona(person);
  if (!p) throw new Error(`no persona "${as}"`);
  await deps.driver.as({ ...p, name: as });
  const steps = deps.signIn?.(person);
  if (!steps?.length || signedIn.has(person)) return undefined;
  signedIn.add(person);
  for (const s of steps) {
    const where = `${person} signs in (personas.yaml, sign_in step ${s.index + 1}: ${stepLabel(s)})`;
    let unmet: Unmet;
    try {
      unmet = await playStep(s, deps, out, signedIn);
    } catch (err) {
      return { expected: where, seen: errorText(err) };
    }
    if (unmet) return { expected: `${where}: ${unmet.expected}`, seen: unmet.seen };
    if (deps.driver.hasPage?.() ?? true) await deps.frame(`${person} signs in · ${stepLabel(s)}`, s);
  }
  await deps.driver.signedIn?.();
  return undefined;
}

/** One step: undefined when it holds, else what failed. Throws when the
 *  driver could not do it (an element not there), which fails it too. */
async function playStep<P>(written: JourneyStep, deps: PlayDeps<P>, out: Played, signedIn: Set<string>): Promise<Unmet> {
  const { driver } = deps;
  const s = deps.resolve ? deps.resolve(written) : written;
  switch (s.verb) {
    case "as":
      return switchTo(s.arg, deps, signedIn, out);
    case "open":
      return void (await driver.open(s.arg));
    case "tap":
      return void (await driver.tap(s.arg));
    case "fill":
      return void (await driver.fill(s.arg));
    case "press":
      return void (await driver.press(s.arg));
    case "wait":
      return void (await driver.wait(s.arg));
    case "scroll":
      return void (await driver.scroll(s.arg));
    case "back":
      return void (await driver.back(s.arg));
    case "reload":
      return void (await driver.reload());
    case "network":
      return void (await driver.network(s.arg));
    case "shoot":
      if (!driver.shoot) throw new Error("this browser has no camera to shoot with");
      return void (await driver.shoot(s.arg));
    case "upload":
      if (!driver.upload) throw new Error("this browser has no file to upload");
      return void (await driver.upload(s.arg));
    case "expect": {
      const missing = await driver.expect(s.arg);
      if (!missing.length) return undefined;
      const looked = await driver.look().catch(() => undefined);
      return { expected: missing.join("; "), seen: seenOf(looked) };
    }
    case "check": {
      if (deps.skip?.has("check")) return undefined;
      const got = await deps.check(s.arg);
      const wrong = Object.entries(s.arg.expect).filter(([path, want]) => !sameValue(atPath(got, path), want));
      if (!wrong.length) return undefined;
      const said = got && typeof got === "object" ? (got as { [CHECK_SAID]?: string })[CHECK_SAID] : undefined;
      return {
        expected: wrong.map(([path, want]) => `${path} = ${JSON.stringify(want)}`).join("; "),
        seen: wrong.map(([path]) => `${path} = ${JSON.stringify(atPath(got, path)) ?? "nothing"}`).join("; ") + (said ? ` — it said: ${said}` : ""),
      };
    }
    case "judge": {
      if (deps.skip?.has("judge")) return undefined;
      if (deps.mode === "free") return void out.notJudged.push(s.index + 1);
      if (!deps.model) return { expected: s.arg, seen: "no model on this server to judge it" };
      const looked = await driver.look();
      const a = await deps.model.judge({ sentence: s.arg, looked });
      out.cost += a.cost;
      out.judged = (out.judged ?? 0) + 1;
      return a.value.holds ? undefined : { expected: s.arg, seen: a.value.why };
    }
  }
}

/** Deep equality the way a journey author means it: numbers and strings
 *  compared as written, objects and lists by their JSON. */
export function sameValue(got: unknown, want: unknown): boolean {
  if (typeof want === "number" && typeof got === "string") return Number(got) === want;
  return JSON.stringify(got) === JSON.stringify(want);
}

/** The page in a line or two, for a failure's `seen`. */
function seenOf(l: Looked | undefined): string {
  if (!l) return "the page could not be read";
  const words = l.text.replace(/\s+/g, " ").trim();
  return `${l.app ? `${l.app}: ` : ""}${words.length > 300 ? `${words.slice(0, 300)}…` : words || "(no text)"}`;
}

export function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0]!.slice(0, 500);
}
