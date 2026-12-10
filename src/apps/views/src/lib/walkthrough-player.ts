// The walkthrough player's moves (components/WalkthroughPlayer.tsx), pure so
// they test without a page: where the manifest is served, which frame shows,
// what Play does, the step bar under the slider, a key's step, how far the
// filmstrip scrolls to keep the frame shown in view, a journey's step
// drawn as the line under the frame, and whether a frame is a phone's.

/** How long each frame shows while playing. */
export const STEP_MS = 800;

/** How often a recording still being made is read again. */
export const RECORDING_POLL_MS = 3_000;

const STATUS_WORDS: Record<string, string> = { recording: "Recording…", done: "Done", stopped: "Stopped" };

/** A manifest's status as the player says it; one it does not know, as written. */
export const statusText = (status: string): string => STATUS_WORDS[status] ?? status;

/** The manifest's served path, which its frames resolve against: the path
 *  itself when it is served (`/artifacts/<runId>/…`, `/jobs/<job>/files/…`),
 *  else the run's `/artifacts/<runId>/<path>`. */
export function servedPath(path: string, runId: string): string {
  return path.startsWith("/") ? path : `/artifacts/${runId}/${path}`;
}

/** A frame taller than it is wide — a phone's (a journey's `viewport: phone`,
 *  390×844): the player draws it at its own shape, as tall as there is room
 *  for, with the words and controls beside it. Square or wider: under it. */
export const isTall = (size: { width: number; height: number } | undefined): boolean => !!size && size.height > size.width * 1.2;

/** The frame shown: the one picked, else (`at` null) the newest while it
 *  records and the first once it is made — a finished recording is watched
 *  from its start — kept within the frames there are. */
export function frameIndex(at: number | null, count: number, recording = true): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(at ?? (recording ? count - 1 : 0), count - 1));
}

/** What picking frame `n` leaves in `at`: `n` — or null, following the
 *  newest frame again, when the pick is the newest of a recording still
 *  being made. */
export function pickFrame(n: number, count: number, recording: boolean): number | null {
  return recording && n >= count - 1 ? null : n;
}

/** Where Play starts: where the reader is, or frame 1 when that is the end. */
export function playFrom(i: number, count: number): number {
  return i >= count - 1 ? 0 : i;
}

/** One beat of play: the next frame, and whether to play on — not once the last is shown. */
export function playBeat(i: number, count: number): { at: number; playing: boolean } {
  const at = Math.min(i + 1, count - 1);
  return { at, playing: at < count - 1 };
}

/** The frame an arrow key steps to — ← one back, → one on, held at the ends —
 *  or null for any other key. */
export function keyStep(key: string, i: number, count: number): number | null {
  if (key === "ArrowLeft") return Math.max(0, i - 1);
  if (key === "ArrowRight") return Math.min(count - 1, i + 1);
  return null;
}

export interface StepSegment {
  /** The darker of the two blues: every other segment, from the first. */
  dark: boolean;
  /** Still ahead of the frame shown: drawn faded. */
  ahead: boolean;
}

/** The bar under the slider: one segment from each frame to the next, two
 *  blues alternating, the ones the frame shown has not reached faded. */
export function stepSegments(count: number, i: number): StepSegment[] {
  return Array.from({ length: Math.max(0, count - 1) }, (_, n) => ({ dark: n % 2 === 0, ahead: n >= i }));
}

/** The filmstrip's `scrollLeft` that shows a thumbnail at `left`, `width`
 *  wide, in a strip `view` wide now scrolled to `scroll`: unchanged when the
 *  thumbnail is in view, else just far enough to bring it in. */
export function stripScroll(left: number, width: number, scroll: number, view: number): number {
  if (left < scroll) return left;
  if (left + width > scroll + view) return Math.min(left, left + width - view);
  return scroll;
}

/** Where the list of steps beside a phone's frame scrolls: the row shown
 *  in its middle, so the steps around it show too, held at either end. */
export function centerScroll(top: number, height: number, view: number, total: number): number {
  return Math.round(Math.max(0, Math.min(top + height / 2 - view / 2, total - view)));
}

/** A step to the next or the one before glides; a jump (the slider dragged
 *  far, a click on a far row, the first draw) goes straight there. */
export const scrollBehavior = (from: number | null, to: number): ScrollBehavior => (from !== null && Math.abs(to - from) === 1 ? "smooth" : "auto");

/** What the header says of the address a recording opened: its host alone.
 *  The address may be a sign-in link whose path is a token (a pod's
 *  `/_pods/open/<token>`), which no page shows. "" for no address. */
export function recordingHost(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

// ── A journey's step, drawn ─────────────────────────────────────────────────
//
// A frame a journey took carries its step (`{ expect: { text: […] } }`). The
// line under the frame draws it in place of the caption's JSON: an icon, a
// word or two, and chips for the words it looks for or types, the elements
// it names by selector and the values it uses. A check (expect, check,
// judge) gets a tick, or a cross where the recording stopped.

/** The icon a line starts with; a check's is a tick. */
export type StepIcon = "check" | "tap" | "type" | "camera" | "wait" | "open" | "scroll" | "back" | "person" | "reload" | "network" | "upload";

/** A piece of a line: words on the screen or typed (`quote`), an element by
 *  its selector (`element`: a `data-testid`'s id alone, `nth` as "3rd"), a
 *  value (an app, a key, a count), or a plain word between them. */
export interface StepChip {
  kind: "quote" | "element" | "value" | "word";
  text: string;
  nth?: string;
}

export interface StepLine {
  icon: StepIcon;
  /** An expect, check or judge: what the test is for. */
  check: boolean;
  lead: string;
  chips: StepChip[];
  /** Small, after the chips: how long a wait took. */
  note?: string;
}

const quote = (text: string): StepChip => ({ kind: "quote", text });
const value = (text: string): StepChip => ({ kind: "value", text });
const word = (text: string): StepChip => ({ kind: "word", text });
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : []);
const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

function ordinal(n: number): string {
  const t = n % 100;
  const s = t >= 11 && t <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${s}`;
}

/** A duration as a line says it: "800 ms", "2.5 s", "20 s". */
export function seconds(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 10_000) return `${Math.round(ms / 100) / 10} s`;
  return `${Math.round(ms / 1000)} s`;
}

/** A selector as a line names it: `[data-testid=row-sent]` by its id, a
 *  trailing `>> nth=2` as "3rd" (`-1`: "last"), anything else as written. */
export function elementChip(selector: string): StepChip {
  const s = selector.trim();
  const nth = /^(.*?)\s*>>\s*nth=(-?\d+)$/.exec(s);
  const base = nth ? nth[1]! : s;
  const id = /^\[data-testid=["']?([^\]"']+)["']?\]$/.exec(base);
  const n = nth ? Number(nth[2]) : undefined;
  return { kind: "element", text: id ? id[1]! : base, ...(n === undefined ? {} : { nth: n < 0 ? "last" : ordinal(n + 1) }) };
}

/** What a tap or a wait aims at: words, a selector, words near another's. */
function target(a: unknown): StepChip[] {
  if (typeof a === "string") return a ? [quote(a)] : [];
  const o = obj(a);
  if (!o) return [];
  return [
    ...(str(o["text"]) ? [quote(o["text"] as string)] : []),
    ...(str(o["selector"]) ? [elementChip(o["selector"] as string)] : []),
    ...(str(o["near"]) ? [word("near"), quote(o["near"] as string)] : []),
  ];
}

/** A check's dot paths and the values they must hold: `pages.length = 3`. */
const pairs = (v: unknown): StepChip[] => Object.entries(obj(v) ?? {}).map(([k, x]) => value(`${k} = ${JSON.stringify(x)}`));

/** What a failed check expected, said as what it expected. */
const FAILED_LEAD: Record<string, string> = { Sees: "Expected to see", "Does not see": "Expected not to see", "App says": "Expected the app to say" };

/**
 * A journey's step as its line under the frame, or null for a frame with no
 * step (a recording no journey made) or a verb it does not know: the player
 * shows the caption then. `waitedMs`: how long the step took (the time since
 * the frame before), said by a wait. `failed`: the recording stopped here.
 */
export function stepLine(step: Record<string, unknown> | undefined, o: { waitedMs?: number; failed?: boolean } = {}): StepLine | null {
  const keys = step ? Object.keys(step) : [];
  if (keys.length !== 1) return null;
  const verb = keys[0]!;
  const a = step![verb];
  const act = (icon: StepIcon, lead: string, chips: StepChip[] = [], note?: string): StepLine => ({ icon, check: false, lead, chips, ...(note ? { note } : {}) });
  const check = (lead: string, chips: StepChip[]): StepLine => ({ icon: "check", check: true, lead: o.failed ? (FAILED_LEAD[lead] ?? lead) : lead, chips });
  switch (verb) {
    case "open": {
      if (typeof a === "string") return act("open", "Open", [value(a)]);
      const x = obj(a) ?? {};
      const named = [str(x["app"]), str(x["link"]), str(x["path"])].filter((v): v is string => !!v);
      return act("open", "Open", named.map(value));
    }
    case "tap":
      return act("tap", "Tap", target(a));
    case "fill": {
      const x = obj(a) ?? {};
      const field = str(x["label"]) ? [quote(x["label"] as string)] : str(x["placeholder"]) ? [quote(x["placeholder"] as string)] : str(x["selector"]) ? [elementChip(x["selector"] as string)] : [];
      const typed = typeof x["value"] === "string" ? (x["value"] as string) : "";
      return typed ? act("type", "Type", [quote(typed), word("into"), ...field]) : act("type", "Clear", field);
    }
    case "press": {
      if (typeof a === "string") return act("type", "Press", [value(a)]);
      const x = obj(a) ?? {};
      return act("type", "Press", [...(str(x["key"]) ? [value(x["key"] as string)] : []), ...(str(x["selector"]) ? [word("in"), elementChip(x["selector"] as string)] : [])]);
    }
    case "wait": {
      if (typeof a === "number") return act("wait", "Wait", [value(seconds(a))]);
      const upTo = typeof obj(a)?.["ms"] === "number" ? (obj(a)!["ms"] as number) : undefined;
      const aim = target(a);
      if (!aim.length) return act("wait", "Wait", upTo !== undefined ? [value(seconds(upTo))] : []);
      const took = o.waitedMs !== undefined && o.waitedMs >= 0 ? seconds(o.waitedMs) : undefined;
      const note = [took, upTo !== undefined ? `up to ${seconds(upTo)}` : undefined].filter(Boolean).join(" · ");
      return act("wait", "Wait for", aim, note || undefined);
    }
    case "scroll": {
      if (typeof a === "string") return act("scroll", "Scroll", [value(a)]);
      const x = obj(a) ?? {};
      if (str(x["selector"])) return act("scroll", "Scroll to", [elementChip(x["selector"] as string)]);
      return act("scroll", "Scroll", typeof x["dy"] === "number" ? [value(`${x["dy"]} px`)] : []);
    }
    case "back":
      return act("back", "Back", a === "app" ? [word("in the app")] : a === "host" ? [word("to the app before")] : []);
    case "shoot":
      return act("camera", "Take", [value(a === 1 ? "1 photo" : `${typeof a === "number" ? a : ""} photos`.trim())]);
    case "as":
      return act("person", "Switch to", str(a) ? [value(a as string)] : []);
    case "reload":
      return act("reload", "Reload");
    case "network":
      return act("network", "Network", str(a) ? [value(a as string)] : []);
    case "upload": {
      const x = obj(a) ?? {};
      const into = str(x["label"]) ? [quote(x["label"] as string)] : str(x["selector"]) ? [elementChip(x["selector"] as string)] : [];
      return act("upload", "Upload", [...(str(x["file"]) ? [value(x["file"] as string)] : []), ...(into.length ? [word("into"), ...into] : [])]);
    }
    case "expect": {
      const x = obj(a) ?? {};
      const seen = [...strs(x["text"]).map(quote), ...strs(x["selector"]).map(elementChip)];
      const unseen = strs(x["no_text"]).map(quote);
      const says = pairs(x["debug"]);
      const chips: StepChip[] = [];
      let lead: string | undefined;
      if (seen.length) {
        lead = "Sees";
        chips.push(...seen);
        if (unseen.length) chips.push(word("and not"), ...unseen);
      } else if (unseen.length) {
        lead = "Does not see";
        chips.push(...unseen);
      }
      if (says.length) {
        if (lead) chips.push(word("and the app says"), ...says);
        else (lead = "App says"), chips.push(...says);
      }
      if (str(x["app"])) chips.push(...(lead ? [word("in")] : []), value(x["app"] as string));
      if (str(x["url"])) chips.push(word("at"), value(x["url"] as string));
      if (x["no_errors"] === true) chips.push(word(lead ? "and no errors" : "no errors"));
      return check(lead ?? "Sees", chips);
    }
    case "check": {
      const x = obj(a) ?? {};
      const what = str(x["step"]) ?? str(x["workflow"]) ?? str(x["run"]);
      return check("Checks", [...(what ? [value(what)] : []), ...pairs(x["expect"])]);
    }
    case "judge":
      return check("Judge", str(a) ? [quote(a as string)] : []);
    default:
      return null;
  }
}
