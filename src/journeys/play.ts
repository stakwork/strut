/**
 * PLAY a journey (plans/app-journeys.md "How it runs" 3): its steps in
 * order, each through a `JourneyDriver` (./driver.ts: strut's app host in
 * the server's browser), with a frame after each for the walkthrough. Pure
 * over its deps, so the rules are tested without a browser:
 *
 * - The first step that does not hold ends the journey: `failed` says which
 *   step, what it expected and what was seen. Nothing after it runs.
 * - `judge` is the only verb that asks a model, and only in `full` mode.
 *   In `free` mode it is listed under `notJudged` and the journey goes on.
 * - A `tap` finds what it names or fails: a model never guesses what a
 *   step meant, so a journey passes only on what its file says.
 */
import { atPath, openOf, personaName, stepLabel, type Journey, type JourneyStep, type Persona } from "./journey.js";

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
 *  step that does not hold, with what it saw in the message. */
export interface JourneyDriver {
  /** Switch to `persona`'s session: the next `open` is theirs. */
  as(persona: Persona & { name: string }): Promise<void>;
  open(app: string, input?: Record<string, string>): Promise<void>;
  tap(t: TapTarget): Promise<void>;
  fill(f: { label?: string; placeholder?: string; selector?: string; value: string }): Promise<void>;
  press(p: string | { key: string; selector?: string }): Promise<void>;
  wait(w: number | string | { text?: string; selector?: string; ms?: number }): Promise<void>;
  scroll(s: "down" | "up" | { selector?: string; dy?: number }): Promise<void>;
  back(where: "app" | "host"): Promise<void>;
  reload(): Promise<void>;
  network(mode: "offline" | "slow" | "normal"): Promise<void>;
  /** The fake camera hands over its next `n` photos (taps the host's shutter). */
  shoot(n: number): Promise<void>;
  /** The expectations not holding once `timeoutMs` ran out (empty: all hold). */
  expect(e: Expectations): Promise<string[]>;
  look(): Promise<Looked>;
}

export interface Expectations {
  app?: string;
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

export interface PlayDeps {
  driver: JourneyDriver;
  mode: JourneyMode;
  /** Absent: no model here — a `judge` in full mode then fails saying so. */
  model?: JourneyModel;
  /** Call a step or workflow on the throwaway strut (`check`). */
  check(c: { step?: string; workflow?: string; config?: Record<string, unknown>; input?: Record<string, unknown> }): Promise<unknown>;
  /** The persona a step names. */
  persona(name: string): Persona | undefined;
  /** Take the walkthrough's frame of where the page is now. */
  frame(caption: string, step?: JourneyStep, failed?: string): Promise<void>;
}

export interface JourneyFailure {
  /** 1-based, as a person counts the file's steps. */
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
  /** Dollars the journey's own model calls cost (`judge`). */
  cost: number;
}

/** Play `j` to its end or its first failure. Never throws for the app's
 *  sake: only the instrument breaking (no browser) escapes. */
export async function playJourney(j: Journey, deps: PlayDeps): Promise<Played> {
  const out: Played = { pass: true, notJudged: [], cost: 0 };
  const { driver } = deps;
  const fail = async (s: JourneyStep, expected: string, seen: string) => {
    out.pass = false;
    out.failed = { step: s.index + 1, verb: s.verb, expected, seen };
    await deps.frame(stepLabel(s), s, `${expected} — ${seen}`).catch(() => undefined);
  };
  await switchTo(j.as, deps);
  for (const s of j.steps) {
    try {
      const failure = await playStep(s, deps, out);
      if (failure) return await fail(s, failure.expected, failure.seen).then(() => out);
    } catch (err) {
      await fail(s, stepLabel(s), errorText(err));
      return out;
    }
    await deps.frame(stepLabel(s), s);
  }
  return out;
}

async function switchTo(as: string, deps: PlayDeps): Promise<void> {
  const p = deps.persona(personaName(as));
  if (!p) throw new Error(`no persona "${as}"`);
  await deps.driver.as({ ...p, name: as });
}

/** One step: undefined when it holds, else what failed. Throws when the
 *  driver could not do it (an element not there), which fails it too. */
async function playStep(s: JourneyStep, deps: PlayDeps, out: Played): Promise<{ expected: string; seen: string } | undefined> {
  const { driver } = deps;
  switch (s.verb) {
    case "as":
      return void (await switchTo(s.arg, deps));
    case "open": {
      const o = openOf(s.arg);
      return void (await driver.open(o.app, o.input));
    }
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
      return void (await driver.back(s.arg ?? "host"));
    case "reload":
      return void (await driver.reload());
    case "network":
      return void (await driver.network(s.arg));
    case "shoot":
      return void (await driver.shoot(s.arg));
    case "expect": {
      const missing = await driver.expect(s.arg);
      if (!missing.length) return undefined;
      const looked = await driver.look().catch(() => undefined);
      return { expected: missing.join("; "), seen: seenOf(looked) };
    }
    case "check": {
      const got = await deps.check(s.arg);
      const wrong = Object.entries(s.arg.expect).filter(([path, want]) => !sameValue(atPath(got, path), want));
      if (!wrong.length) return undefined;
      return {
        expected: wrong.map(([path, want]) => `${path} = ${JSON.stringify(want)}`).join("; "),
        seen: wrong.map(([path]) => `${path} = ${JSON.stringify(atPath(got, path)) ?? "nothing"}`).join("; "),
      };
    }
    case "judge": {
      if (deps.mode === "free") return void out.notJudged.push(s.index + 1);
      if (!deps.model) return { expected: s.arg, seen: "no model on this server to judge it" };
      const looked = await driver.look();
      const a = await deps.model.judge({ sentence: s.arg, looked });
      out.cost += a.cost;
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

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split("\n")[0]!.slice(0, 500);
}
