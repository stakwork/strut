/**
 * A REQUIREMENTS card (plans/requirements-card.md): the artifact kind `prd`,
 * a job's `prd.json` — why the work is wanted, what it must do (most
 * important first), the few decisions that are the person's (each a choice
 * of options, the job's suggestion already picked), the values it needs (a
 * box already holding its default) and what is left out for now. Strut's
 * own UI draws it (`strut/views` PrdCard); the canvas reads and writes the
 * same shape.
 *
 * `parsePrd` reads a file, whatever a job made of the shape, `prdStanding`
 * reads the card as it stands — what the file holds, under what the person
 * changed on it — `prdAnswers` writes that as the one message Go sends the
 * job: every answer in it, a value left alone the same as one typed — and
 * `prdSettled` says when a card asks nothing more. Pure.
 */

const STATUSES = ["proposed", "accepted", "dropped"] as const;
export type PrdStatus = (typeof STATUSES)[number];

const SIGNALS = ["obvious-keep", "likely-defer", "decide"] as const;
export type PrdSignal = (typeof SIGNALS)[number];

export interface PrdRequirement {
  id: string;
  text: string;
  status: PrdStatus;
  /** Who wrote it: `person` or `agent`. */
  by?: string;
  /** The story it belongs to (the canvas's; not drawn). */
  story?: string;
  /** Why keep this requirement (concrete upside). */
  pro?: string;
  /** Cost, risk, or trade-off of keeping this requirement. */
  con?: string;
  /** Triage hint: obvious keep, likely cut/defer, or judgment call. */
  signal?: PrdSignal;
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
  /** At least one. */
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
  /** Empty when the file gave none. */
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
/** A value's words: text that says something, a number as written. Anything else is none. */
const text = (x: unknown): string => (typeof x === "string" && x.trim() ? x : typeof x === "number" && Number.isFinite(x) ? String(x) : "");
/** The first of `keys` an object holds anything under. */
const given = (o: Record<string, unknown>, ...keys: string[]): unknown => keys.map((k) => o[k]).find((x) => x !== undefined && x !== null);
/** The first of `keys` an object holds words under. */
const textOf = (o: Record<string, unknown>, ...keys: string[]): string => keys.map((k) => text(o[k])).find(Boolean) ?? "";
/** A list as it is, a lone value as a list of one, nothing as none. */
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
/** A part written as its words alone is the part with only those. */
const parts = (x: unknown, key: string): Record<string, unknown>[] => list(x).flatMap((p) => (isRecord(p) ? [p] : text(p) ? [{ [key]: p }] : []));
/** Lines of words: blank ones, and what is not words, left out. */
const texts = (x: unknown): string[] => list(x).map((t) => (isRecord(t) ? textOf(t, "text", "title", "name") : text(t))).filter(Boolean);
/**
 * Hands each of the parts in `lists` its id: its own, else (it has none, or
 * an earlier part has the same) the first of `make(at + 1)`, `make(at + 2)`,
 * … that no part here was given, so an id the job wrote still names what it
 * named.
 */
const idGiver = (...lists: unknown[]) => {
  const theirs = new Set(lists.flatMap(list).flatMap((x) => (isRecord(x) && text(x["id"]) ? [text(x["id"])] : [])));
  const out = new Set<string>();
  return (own: unknown, at: number, make: (n: number) => string): string => {
    let id = text(own);
    for (let n = at + 1; !id || out.has(id); n++) id = theirs.has(make(n)) ? "" : make(n);
    out.add(id);
    return id;
  };
};
const SIGNAL_ALIASES: Readonly<Record<string, PrdSignal>> = {
  "obvious-keep": "obvious-keep",
  "obvious": "obvious-keep",
  "keep": "obvious-keep",
  "must": "obvious-keep",
  "must-have": "obvious-keep",
  "core": "obvious-keep",
  "likely-defer": "likely-defer",
  "likely-cut": "likely-defer",
  "defer": "likely-defer",
  "cut": "likely-defer",
  "later": "likely-defer",
  "optional": "likely-defer",
  "nice-to-have": "likely-defer",
  "decide": "decide",
  "decision": "decide",
  "needs-decision": "decide",
  "judgment": "decide",
  "judgment-call": "decide",
  "review": "decide",
  "tradeoff": "decide",
};

const parseSignal = (x: unknown): PrdSignal | undefined => {
  const raw = text(x).trim().toLowerCase().replace(/[\s_/]+/g, "-");
  return raw ? SIGNAL_ALIASES[raw] : undefined;
};

const joinPoint = (single: unknown, plural: unknown): string => {
  const one = text(single);
  if (one) return one;
  const many = texts(plural);
  return many.length ? many.join("; ") : "";
};

const same = (a: string | undefined, b: string) => a?.trim().toLowerCase() === b;

/**
 * A file's JSON, with what a model wraps it in or leaves in it: a code
 * fence or words around it, comments, a comma before a closing bracket.
 */
function readJson(file: string): unknown {
  try {
    return JSON.parse(file);
  } catch (err) {
    const from = file.indexOf("{");
    const to = file.lastIndexOf("}");
    if (from < 0 || to < from) throw err;
    // Each pass steps over the strings, so what is inside one stays.
    const string = /"(?:[^"\\]|\\.)*"/.source;
    const outside = (s: string, drop: RegExp) => s.replace(new RegExp(`(${string})|${drop.source}`, "g"), (_, str?: string) => str ?? "");
    try {
      return JSON.parse(outside(outside(file.slice(from, to + 1), /\/\/[^\n]*|\/\*[^]*?\*\//), /,(?=\s*[}\]])/));
    } catch {
      throw err;
    }
  }
}

/**
 * A `prd.json` — its text, or the value read from it — read as the card it
 * means. A job writes the shape from an example, so what it gets wrong is
 * read, never refused: a card that will not draw is a wall of text again.
 *
 * - Nothing is counted: any number of options, pros, cons and decisions.
 * - A part with no `id`, or one already used, is given one (`r1`, `d1`,
 *   `q1`; an option `a`, `b`, …).
 * - A requirement, option, value or left-out line may be its words alone.
 *   A requirement's `status` is proposed unless it says accepted or dropped.
 * - A decision's `suggested` and `chosen` name an option by its id or its
 *   words, or the option says so itself; with no suggestion it is the
 *   first, and a `chosen` naming none is no choice. A decision with no
 *   options is a value to type.
 * - A value's `default` is empty when absent, and a number only when it
 *   reads as one.
 * - Other names real jobs wrote are read too: `suggestion`, `recommended`,
 *   `values`, `leftOut`, `label`, …
 *
 * Refused only when there is no card to draw: not JSON, not an object, or
 * none of a card's parts.
 */
export function parsePrd(value: unknown): PrdParse {
  let v = value;
  if (typeof v === "string") {
    try {
      v = readJson(v);
    } catch (err) {
      return { ok: false, problems: [`not JSON: ${err instanceof Error ? err.message : String(err)}`] };
    }
  }
  if (!isRecord(v)) return { ok: false, problems: ["not an object"] };
  const id = idGiver(v["requirements"], v["decisions"], given(v, "questions", "values"));

  const requirements = parts(v["requirements"], "text").flatMap((o, i): PrdRequirement[] => {
    const words = textOf(o, "text", "requirement", "title", "name");
    if (!words) return [];
    const status = STATUSES.find((s) => same(text(o["status"]), s)) ?? "proposed";
    const by = text(o["by"]);
    const story = text(o["story"]);
    const pro = joinPoint(o["pro"], o["pros"]);
    const con = joinPoint(o["con"], o["cons"]);
    const signal = parseSignal(given(o, "signal", "triage", "priority_signal"));
    return [
      {
        id: id(o["id"], i, (n) => `r${n}`),
        text: words,
        status,
        ...(by ? { by } : {}),
        ...(story ? { story } : {}),
        ...(pro ? { pro } : {}),
        ...(con ? { con } : {}),
        ...(signal ? { signal } : {}),
      },
    ];
  });

  const questions: PrdQuestion[] = [];
  const question = (o: Record<string, unknown>, words: string): void => {
    const filled = (x: unknown): string | null => (typeof x === "string" ? x : typeof x === "number" || typeof x === "boolean" ? String(x) : null);
    const held = filled(given(o, "default", "suggested", "suggestion")) ?? "";
    const answer = filled(given(o, "answer", "chosen"));
    const number = (s: string | null) => !s?.trim() || Number.isFinite(Number(s));
    const unit = text(o["unit"]);
    questions.push({
      id: id(o["id"], questions.length, (n) => `q${n}`),
      text: words,
      type: same(text(o["type"]), "number") && number(held) && number(answer) ? "number" : "text",
      default: held,
      ...(unit ? { unit } : {}),
      answer,
    });
  };

  const decisions = parts(v["decisions"], "question").flatMap((o, i): PrdDecision[] => {
    const asked = textOf(o, "question", "text", "title", "name");
    const optionId = idGiver(given(o, "options", "choices"));
    const options = parts(given(o, "options", "choices"), "text").flatMap((p, j) => {
      const words = textOf(p, "text", "label", "title", "name");
      if (!words) return [];
      const short = text(p["short"]);
      const meets = p["meets"] === undefined ? undefined : texts(p["meets"]);
      const option: PrdOption = {
        id: optionId(p["id"], j, (n) => (n <= 26 ? String.fromCharCode(96 + n) : `o${n}`)),
        text: words,
        ...(short ? { short } : {}),
        pros: texts(p["pros"]),
        cons: texts(p["cons"]),
        ...(meets ? { meets } : {}),
      };
      return [{ option, flagged: [p["suggested"], p["recommended"], p["default"]].includes(true) }];
    });
    if (!options.length) {
      // Nothing to pick from: the person types the answer.
      if (asked) question(o, asked);
      return [];
    }
    /** The option `x` names: by its id, else by its words. */
    const named = (x: unknown): string | undefined => {
      const said = text(isRecord(x) ? given(x, "id", "text") : x).trim().toLowerCase();
      if (!said) return undefined;
      return (options.find(({ option }) => same(option.id, said)) ?? options.find(({ option }) => same(option.text, said) || same(option.short, said)))?.option.id;
    };
    return [
      {
        id: id(o["id"], i, (n) => `d${n}`),
        question: asked,
        reversible: o["reversible"] !== false,
        options: options.map(({ option }) => option),
        suggested: named(given(o, "suggested", "suggestion", "recommended", "recommendation", "default")) ?? (options.find((p) => p.flagged) ?? options[0]!).option.id,
        chosen: named(o["chosen"]) ?? null,
      },
    ];
  });

  for (const o of parts(given(v, "questions", "values"), "text")) {
    const words = textOf(o, "text", "question", "label", "title", "name");
    if (words) question(o, words);
  }

  const out = texts(given(v, "out", "leftOut", "left_out", "notNow", "not_now", "outOfScope", "out_of_scope"));
  const why = text(v["why"]);

  let canvas: Prd["canvas"];
  const c = v["canvas"];
  if (isRecord(c) && text(c["initiative"])) {
    const refs = Object.fromEntries(Object.entries(isRecord(c["refs"]) ? c["refs"] : {}).flatMap(([k, r]) => (text(r) ? [[k, text(r)]] : [])));
    const link = text(c["link"]);
    canvas = { initiative: text(c["initiative"]), refs, ...(link ? { link } : {}) };
  }

  if (!text(v["title"]) && !why && !requirements.length && !decisions.length && !questions.length && !out.length) {
    return { ok: false, problems: ["none of a card's parts"] };
  }
  return { ok: true, prd: { v: 1, title: text(v["title"]) || "Requirements", why, requirements, decisions, questions, out, ...(canvas ? { canvas } : {}) } };
}

/** Next option id for a decision (`a`, `b`, …, `z`, `o27`, …), skipping any already used. */
export function nextPrdOptionId(options: ReadonlyArray<Pick<PrdOption, "id">>): string {
  const taken = new Set(options.map((o) => o.id));
  for (let n = options.length + 1; ; n++) {
    const id = n <= 26 ? String.fromCharCode(96 + n) : `o${n}`;
    if (!taken.has(id)) return id;
  }
}

/** What the person changed on the card, over what its file holds. */
export interface PrdPicks {
  /** A requirement's id → kept (true) or dropped (false). */
  keep?: Readonly<Record<string, boolean>>;
  /** Requirements the person added, in their words, in order, each kept or dropped. */
  added?: ReadonlyArray<{ text: string; keep: boolean }>;
  /** A decision's id → choices the person added to it, in order. */
  addedOptions?: Readonly<Record<string, ReadonlyArray<PrdOption>>>;
  /** A decision's id → the option picked. */
  chosen?: Readonly<Record<string, string>>;
  /** A question's id → what its box holds. */
  values?: Readonly<Record<string, string>>;
}

/** True when any requirement carries triage metadata (pro, con, or signal). */
export function prdHasTriage(prd: Prd): boolean {
  return prd.requirements.some((r) => Boolean(r.pro || r.con || r.signal));
}

/** The card as it stands: each answer, the person's change or else what the file holds. */
export interface PrdStanding {
  /** The card's own, in order: kept unless dropped (on the card, or in the file). */
  requirements: Array<{ id: string; text: string; keep: boolean; pro?: string; con?: string; signal?: PrdSignal }>;
  /** The person's own lines, blank ones left out. */
  added: Array<{ text: string; keep: boolean }>;
  /** Each decision (with any person-added choices appended) and its option picked: the person's, else what Go sent, else the suggestion. */
  decisions: Array<{ decision: PrdDecision; option: PrdOption }>;
  /** Each question and what its box holds: the person's, else what Go sent, else the default. */
  questions: Array<{ question: PrdQuestion; value: string }>;
}

export function prdStanding(prd: Prd, picks: PrdPicks = {}): PrdStanding {
  return {
    requirements: prd.requirements.map((r) => ({
      id: r.id,
      text: r.text,
      keep: picks.keep?.[r.id] ?? r.status !== "dropped",
      ...(r.pro ? { pro: r.pro } : {}),
      ...(r.con ? { con: r.con } : {}),
      ...(r.signal ? { signal: r.signal } : {}),
    })),
    added: (picks.added ?? []).map((a) => ({ text: a.text.trim(), keep: a.keep })).filter((a) => a.text),
    decisions: prd.decisions.map((base) => {
      const seen = new Set(base.options.map((o) => o.id));
      const extra: PrdOption[] = [];
      for (const o of picks.addedOptions?.[base.id] ?? []) {
        const trimmed = o.text.trim();
        if (!trimmed || seen.has(o.id)) continue;
        seen.add(o.id);
        extra.push({ ...o, text: trimmed });
      }
      const decision = extra.length ? { ...base, options: [...base.options, ...extra] } : base;
      const pick = [picks.chosen?.[decision.id], decision.chosen, decision.suggested].find((o) => o && decision.options.some((x) => x.id === o));
      return { decision, option: decision.options.find((x) => x.id === pick) ?? decision.options[0]! };
    }),
    questions: prd.questions.map((question) => ({ question, value: (picks.values?.[question.id] ?? question.answer ?? question.default).trim() })),
  };
}

/**
 * Nothing left on the card for the person to answer: every requirement
 * accepted or dropped, every decision `chosen` and every question
 * `answer`ed — what a job writes once Go's answers are in. A job lists its
 * card again on later turns (the same id every turn), so a newer version
 * is not by itself a new question: one that asks nothing has no Go.
 */
export function prdSettled(prd: Prd): boolean {
  return (
    prd.requirements.every((r) => r.status !== "proposed") &&
    prd.decisions.every((d) => d.chosen !== null) &&
    prd.questions.every((q) => q.answer !== null)
  );
}

/** Words in quotes, on one line: a quote or a line break inside escaped. */
const quoted = (s: string) => JSON.stringify(s);

/**
 * The message Go sends: the card as it stands, every answer in it — a
 * suggestion or a default left alone is the person's answer as much as one
 * they changed, so nothing marks it.
 *
 *   [prd] Go on "<title>" (prd v<N>):
 *   - keep: r1, r2, r3, r4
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
    `- keep: ${kept.join(", ") || "none"}`,
    ...(dropped.length ? [`- drop: ${dropped.join(", ")}`] : []),
    ...s.added.filter((a) => a.keep).map((a) => `- add: ${quoted(a.text)}`),
    ...s.decisions.map(({ decision, option }) => `- ${decision.id} ${quoted(decision.question)}: ${option.id} ${quoted(option.text)}`),
    ...s.questions.map(({ question, value }) => `- ${question.id} ${quoted(question.text)}: ${quoted(value)}${question.unit ? ` ${question.unit}` : ""}`),
  ].join("\n");
}
