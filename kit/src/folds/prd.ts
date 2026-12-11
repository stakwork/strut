/**
 * A REQUIREMENTS card (plans/requirements-card.md): the artifact kind `prd`,
 * a job's `prd.json` — why the work is wanted, what it must do (most
 * important first), the few decisions that are the person's (each a choice
 * of options, the job's suggestion already picked), the values it needs (a
 * box already holding its default) and what is left out for now. Strut's
 * own UI draws it (`strut/views` PrdCard); the canvas reads and writes the
 * same shape.
 *
 * `parsePrd` holds a file to the contract, `prdStanding` reads the card as
 * it stands — what the file holds, under what the person changed on it —
 * and `prdAnswers` writes that as the one message Go sends the job: every
 * answer in it, a value left alone the same as one typed. Pure.
 */

const STATUSES = ["proposed", "accepted", "dropped"] as const;
export type PrdStatus = (typeof STATUSES)[number];

/** Options a decision offers, at least and at most. */
export const PRD_OPTIONS = { min: 2, max: 4 } as const;
/** Pros, and cons, an option lists at most. */
export const PRD_POINTS_MAX = 2;
/** Decisions not yet settled (no `chosen`) a card puts to the person at most. */
export const PRD_OPEN_DECISIONS_MAX = 5;

export interface PrdRequirement {
  id: string;
  text: string;
  status: PrdStatus;
  /** Who wrote it: `person` or `agent`. */
  by?: string;
  /** The story it belongs to (the canvas's; not drawn). */
  story?: string;
}

export interface PrdOption {
  id: string;
  text: string;
  /** A word or two for the closed card's line; `text` when absent. */
  short?: string;
  pros: string[];
  cons: string[];
  /** The requirements it meets (the canvas's; not drawn). */
  meets?: string[];
}

export interface PrdDecision {
  id: string;
  question: string;
  /** False: hard to change later. */
  reversible: boolean;
  options: PrdOption[];
  /** The option already picked. */
  suggested: string;
  /** What Go sent, once it has. */
  chosen: string | null;
}

export interface PrdQuestion {
  id: string;
  text: string;
  type: "number" | "text";
  /** What the box already holds. */
  default: string;
  unit?: string;
  /** What Go sent, once it has. */
  answer: string | null;
}

export interface Prd {
  v: 1;
  title: string;
  why: string;
  /** Most important first: the order is the priority. */
  requirements: PrdRequirement[];
  decisions: PrdDecision[];
  questions: PrdQuestion[];
  /** Left out for now. */
  out: string[];
  /** Only on a card that lives on the canvas: the ref of each part, and
   *  `link`, where "Open on the canvas" goes (an app deep link the host
   *  follows), when the canvas wrote one. */
  canvas?: { initiative: string; refs: Record<string, string>; link?: string };
}

export type PrdParse = { ok: true; prd: Prd } | { ok: false; problems: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const said = (v: unknown) => JSON.stringify(v) ?? String(v);

/**
 * A `prd.json` — its text, or the value read from it — checked against the
 * contract: `v` 1, a title and a why; each requirement's `status` proposed,
 * accepted or dropped; each decision with 2–4 options, each option at most
 * two pros and two cons, a `suggested` (and a `chosen`, once there is one)
 * naming one of them; each question with a `default`, `type` number or text
 * (text when absent); at most 5 decisions still open; every id unique;
 * `canvas`, when there, naming its initiative (and its `link`, when there,
 * text). Every problem is named, with where it is.
 */
export function parsePrd(value: unknown): PrdParse {
  let v = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch (err) {
      return { ok: false, problems: [`not JSON: ${err instanceof Error ? err.message : String(err)}`] };
    }
  }
  if (!isRecord(v)) return { ok: false, problems: ["not an object"] };
  const problems: string[] = [];
  const ids = new Set<string>();
  const text = (x: unknown, at: string): string => {
    if (typeof x === "string" && x.trim()) return x;
    problems.push(`${at}: ${x === undefined ? "missing" : `${said(x)} is not text`}`);
    return "";
  };
  const optionalText = (x: unknown, at: string): string | undefined => (x === undefined || x === null ? undefined : text(x, at));
  const id = (x: unknown, at: string, seen = ids): string => {
    const s = text(x, at);
    if (s && seen.has(s)) problems.push(`${at}: "${s}" is used twice`);
    if (s) seen.add(s);
    return s;
  };
  const list = (x: unknown, at: string, required: boolean): unknown[] => {
    if (Array.isArray(x)) return x;
    if (x !== undefined || required) problems.push(`${at}: ${x === undefined ? "missing" : "not a list"}`);
    return [];
  };
  const texts = (x: unknown, at: string): string[] => list(x, at, false).map((t, i) => text(t, `${at}[${i}]`));
  const objects = (x: unknown, at: string, required: boolean) =>
    list(x, at, required).flatMap((o, i) => {
      if (isRecord(o)) return [{ o, at: `${at}[${i}]` }];
      problems.push(`${at}[${i}]: not an object`);
      return [];
    });

  if (v["v"] !== 1) problems.push(`v: ${v["v"] === undefined ? "missing" : `${said(v["v"])}`}, expected 1`);
  const title = text(v["title"], "title");
  const why = text(v["why"], "why");

  const requirements = objects(v["requirements"], "requirements", true).map(({ o, at }): PrdRequirement => {
    const status = o["status"];
    if (!STATUSES.includes(status as PrdStatus)) problems.push(`${at}.status: ${said(status)} is not ${STATUSES.slice(0, -1).join(", ")} or ${STATUSES.at(-1)}`);
    const by = optionalText(o["by"], `${at}.by`);
    const story = optionalText(o["story"], `${at}.story`);
    return { id: id(o["id"], `${at}.id`), text: text(o["text"], `${at}.text`), status: status as PrdStatus, ...(by ? { by } : {}), ...(story ? { story } : {}) };
  });

  const decisions = objects(v["decisions"], "decisions", false).map(({ o, at }): PrdDecision => {
    const own = new Set<string>();
    const options = objects(o["options"], `${at}.options`, true).map(({ o: p, at: pat }): PrdOption => {
      const pros = texts(p["pros"], `${pat}.pros`);
      const cons = texts(p["cons"], `${pat}.cons`);
      if (pros.length > PRD_POINTS_MAX) problems.push(`${pat}.pros: ${pros.length}, at most ${PRD_POINTS_MAX}`);
      if (cons.length > PRD_POINTS_MAX) problems.push(`${pat}.cons: ${cons.length}, at most ${PRD_POINTS_MAX}`);
      const short = optionalText(p["short"], `${pat}.short`);
      const meets = p["meets"] === undefined ? undefined : texts(p["meets"], `${pat}.meets`);
      return { id: id(p["id"], `${pat}.id`, own), text: text(p["text"], `${pat}.text`), ...(short ? { short } : {}), pros, cons, ...(meets ? { meets } : {}) };
    });
    if (Array.isArray(o["options"]) && (options.length < PRD_OPTIONS.min || options.length > PRD_OPTIONS.max)) {
      problems.push(`${at}.options: ${options.length}, expected ${PRD_OPTIONS.min} to ${PRD_OPTIONS.max}`);
    }
    const names = (x: unknown, field: string) => {
      if (typeof x !== "string" || !own.has(x)) problems.push(`${at}.${field}: ${x === undefined ? "missing" : `${said(x)} names none of its options`}`);
    };
    names(o["suggested"], "suggested");
    const chosen = o["chosen"] === undefined || o["chosen"] === null ? null : o["chosen"];
    if (chosen !== null) names(chosen, "chosen");
    const reversible = o["reversible"];
    if (reversible !== undefined && typeof reversible !== "boolean") problems.push(`${at}.reversible: ${said(reversible)} is not true or false`);
    return {
      id: id(o["id"], `${at}.id`),
      question: text(o["question"], `${at}.question`),
      reversible: reversible !== false,
      options,
      suggested: String(o["suggested"] ?? ""),
      chosen: chosen === null ? null : String(chosen),
    };
  });
  const open = decisions.filter((d) => d.chosen === null).length;
  if (open > PRD_OPEN_DECISIONS_MAX) problems.push(`decisions: ${open} open, at most ${PRD_OPEN_DECISIONS_MAX}`);

  const questions = objects(v["questions"], "questions", false).map(({ o, at }): PrdQuestion => {
    const type = o["type"] ?? "text";
    if (type !== "number" && type !== "text") problems.push(`${at}.type: ${said(type)} is not number or text`);
    const value = (x: unknown, field: string, required: boolean): string | null => {
      if (x === undefined || x === null) {
        if (required) problems.push(`${at}.${field}: missing`);
        return null;
      }
      if (typeof x !== "string" && typeof x !== "number") {
        problems.push(`${at}.${field}: ${said(x)} is not a value`);
        return null;
      }
      const s = String(x);
      if (type === "number" && (!s.trim() || !Number.isFinite(Number(s)))) problems.push(`${at}.${field}: ${said(x)} is not a number`);
      return s;
    };
    const unit = optionalText(o["unit"], `${at}.unit`);
    return {
      id: id(o["id"], `${at}.id`),
      text: text(o["text"], `${at}.text`),
      type: type === "number" ? "number" : "text",
      default: value(o["default"], "default", true) ?? "",
      ...(unit ? { unit } : {}),
      answer: value(o["answer"], "answer", false),
    };
  });

  const out = texts(v["out"], "out");

  let canvas: Prd["canvas"];
  if (v["canvas"] !== undefined && v["canvas"] !== null) {
    const c = v["canvas"];
    if (!isRecord(c)) problems.push("canvas: not an object");
    else {
      const refs: Record<string, string> = {};
      if (c["refs"] !== undefined && !isRecord(c["refs"])) problems.push("canvas.refs: not an object");
      for (const [k, r] of Object.entries(isRecord(c["refs"]) ? c["refs"] : {})) refs[k] = text(r, `canvas.refs.${k}`);
      const link = optionalText(c["link"], "canvas.link");
      canvas = { initiative: text(c["initiative"], "canvas.initiative"), refs, ...(link ? { link } : {}) };
    }
  }

  if (problems.length) return { ok: false, problems };
  return { ok: true, prd: { v: 1, title, why, requirements, decisions, questions, out, ...(canvas ? { canvas } : {}) } };
}

/** What the person changed on the card, over what its file holds. */
export interface PrdPicks {
  /** The person's edited brief (blank falls back to the file's). */
  why?: string;
  /** A requirement's id → kept (true) or dropped (false). */
  keep?: Readonly<Record<string, boolean>>;
  /** A requirement's id → the person's edited wording (blank falls back to the file's). */
  edited?: Readonly<Record<string, string>>;
  /** Requirements the person added, in their words, in order, each kept or dropped. */
  added?: ReadonlyArray<{ text: string; keep: boolean }>;
  /** A decision's id → the option picked. */
  chosen?: Readonly<Record<string, string>>;
  /** A question's id → what its box holds. */
  values?: Readonly<Record<string, string>>;
}

/** The card as it stands: each answer, the person's change or else what the file holds. */
export interface PrdStanding {
  /** The brief: the person's edit, else what the file holds. */
  why: string;
  /** True when the person changed the brief from the file's. */
  whyEdited: boolean;
  /** The card's own, in order: kept unless dropped (on the card, or in the file), with edited text when changed. */
  requirements: Array<{ id: string; text: string; keep: boolean; edited: boolean }>;
  /** The person's own lines, blank ones left out. */
  added: Array<{ text: string; keep: boolean }>;
  /** Each decision and its option picked: the person's, else what Go sent, else the suggestion. */
  decisions: Array<{ decision: PrdDecision; option: PrdOption }>;
  /** Each question and what its box holds: the person's, else what Go sent, else the default. */
  questions: Array<{ question: PrdQuestion; value: string }>;
}

export function prdStanding(prd: Prd, picks: PrdPicks = {}): PrdStanding {
  const editedWhy = picks.why?.trim();
  const whyEdited = Boolean(editedWhy && editedWhy !== prd.why.trim());
  return {
    why: whyEdited ? editedWhy! : prd.why,
    whyEdited,
    requirements: prd.requirements.map((r) => {
      const next = picks.edited?.[r.id]?.trim();
      const edited = Boolean(next && next !== r.text.trim());
      return { id: r.id, text: edited ? next! : r.text, keep: picks.keep?.[r.id] ?? r.status !== "dropped", edited };
    }),
    added: (picks.added ?? []).map((a) => ({ text: a.text.trim(), keep: a.keep })).filter((a) => a.text),
    decisions: prd.decisions.map((decision) => {
      const pick = [picks.chosen?.[decision.id], decision.chosen, decision.suggested].find((o) => o && decision.options.some((x) => x.id === o));
      return { decision, option: decision.options.find((x) => x.id === pick) ?? decision.options[0]! };
    }),
    questions: prd.questions.map((question) => ({ question, value: (picks.values?.[question.id] ?? question.answer ?? question.default).trim() })),
  };
}

/** Words in quotes, on one line: a quote or a line break inside escaped. */
const quoted = (s: string) => JSON.stringify(s);

/**
 * The message Go sends: the card as it stands, every answer in it — a
 * suggestion or a default left alone is the person's answer as much as one
 * they changed, so nothing marks it.
 *
 *   [prd] Go on "<title>" (prd v<N>):
 *   - why: "<edited brief>"
 *   - keep: r1, r2, r3, r4
 *   - edit r2: "<edited requirement>"
 *   - drop: r5
 *   - add: "<the person's words>"
 *   - d1 "<question>": a "<option text>"
 *   - q1 "<question>": "3" days
 *
 * `version` is the card's, the how-manieth the job delivered.
 */
export function prdAnswers(prd: Prd, picks: PrdPicks = {}, version = 1): string {
  const s = prdStanding(prd, picks);
  const kept = s.requirements.filter((r) => r.keep).map((r) => r.id);
  const dropped = s.requirements.filter((r) => !r.keep).map((r) => r.id);
  return [
    `[prd] Go on ${quoted(prd.title)} (prd v${version}):`,
    ...(s.whyEdited ? [`- why: ${quoted(s.why)}`] : []),
    `- keep: ${kept.join(", ") || "none"}`,
    ...s.requirements.filter((r) => r.keep && r.edited).map((r) => `- edit ${r.id}: ${quoted(r.text)}`),
    ...(dropped.length ? [`- drop: ${dropped.join(", ")}`] : []),
    ...s.added.filter((a) => a.keep).map((a) => `- add: ${quoted(a.text)}`),
    ...s.decisions.map(({ decision, option }) => `- ${decision.id} ${quoted(decision.question)}: ${option.id} ${quoted(option.text)}`),
    ...s.questions.map(({ question, value }) => `- ${question.id} ${quoted(question.text)}: ${quoted(value)}${question.unit ? ` ${question.unit}` : ""}`),
  ].join("\n");
}
