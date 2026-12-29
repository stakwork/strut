/**
 * Dictation's vocabulary (plans/dictation-models.md): the rewrite of a
 * transcript before it is typed, and what an edit of the typed text teaches.
 *
 * Code finds and builds; a small local model (the fixer, fixer.ts) only
 * scores. The model never writes text:
 *
 * - Learn (`mishearings`, the dictation/correction step): the edit is diffed
 *   here; each short change that could sound like what was typed is asked
 *   yes/no, and learned when the model puts more weight on yes.
 * - Fix (`rewrite`, POST /audio/transcribe): `recall` finds spans that may be
 *   a vocabulary word; each is kept when the model finds the sentence with
 *   the word likelier than as heard. Fillers and doubled words go by rule; a
 *   phrase the speaker took back goes when the model names it and code finds
 *   it right before its cue.
 * - With no fixer (none picked, or too slow): fillers and doubled words still
 *   go by rule, and only exact learned mishearings of two or more words are
 *   applied (`heardOnly`); nothing is learned from edits.
 *
 * Pure over a `Lexicon` (memory/lexicon's output) and a `Fixer`, so both are
 * tested with scores injected.
 */

/** memory/lexicon's output (dictation/_graph.ts), as dictation reads it. */
export interface Lexicon {
  entries: LexiconEntry[];
  /** Pairs the user undid: never learned again. */
  undone: { value: string; written: string }[];
  /** The type a new word is made as (the one with role dictation); its entities are taught to dictation. */
  lingoType?: string;
  /** The record type a mishearing is kept as. */
  mishearing?: string;
  /** The type a person is (the user type's parent): a full name learned from an edit is made as one. */
  personType?: string;
}

export interface LexiconEntry {
  refId: string;
  type: string;
  name: string;
  /** Correct ways to write it, the name first ("Bitcoin", "BTC"). */
  written: string[];
  heard: Heard[];
  dictationOff: boolean;
  /** Current facts it is in, its mishearings among them. */
  facts: number;
}

/** A mishearing: dictation writes `value` for `form` (null: the entity's name). */
export interface Heard {
  refId: string;
  value: string;
  form: string | null;
}

/** One change the rewrite made: `heard` at offset `at` of the transcript
 *  became `written` ("" when it was removed: a filler, a doubled word, a
 *  phrase taken back). */
export interface Change {
  heard: string;
  written: string;
  at: number;
}

export interface Mishearing {
  heard: string;
  written: string;
  /** Learn `written` as a term with no mapping: dictation's text is a code
   *  of its own ("PH" → "P8"), so recall finds the code by its near
   *  spellings and each sentence decides. */
  term?: true;
  /** The full name the user's words are part of in the edited sentence
   *  ("Paul Itoi" for Etoy → Itoi in "My boss is called Paul Itoi."): the
   *  mapping is kept on that person, made when nothing writes the name, so
   *  recall finds the whole name however it is next misspelled. */
  name?: string;
}

/** memory/lexicon's output → a Lexicon. */
export function lexiconFrom(output: any): Lexicon {
  const entries: LexiconEntry[] = [];
  for (const e of output?.entities ?? []) {
    if (typeof e?.ref_id !== "string" || typeof e?.name !== "string") continue;
    const heard: Heard[] = [];
    for (const h of e.heard ?? []) {
      if (typeof h?.ref_id === "string" && typeof h?.value === "string") heard.push({ refId: h.ref_id, value: h.value, form: typeof h.form === "string" ? h.form : null });
    }
    const written = Array.isArray(e.written) ? e.written.filter((w: unknown): w is string => typeof w === "string") : [e.name];
    entries.push({
      refId: e.ref_id, type: typeof e.type === "string" ? e.type : "", name: e.name, written, heard,
      dictationOff: e.dictation_off === true, facts: typeof e.facts === "number" ? e.facts : 0,
    });
  }
  const undone: Lexicon["undone"] = [];
  for (const u of output?.undone ?? []) {
    const written = typeof u?.form === "string" ? u.form : u?.entity?.name;
    if (typeof u?.value === "string" && typeof written === "string") undone.push({ value: u.value, written });
  }
  return {
    entries, undone,
    ...(typeof output?.lingo_type === "string" ? { lingoType: output.lingo_type } : {}),
    ...(typeof output?.mishearing === "string" ? { mishearing: output.mishearing } : {}),
    ...(typeof output?.person_type === "string" ? { personType: output.person_type } : {}),
  };
}

/** The entry with `text` among its written forms, matched without case,
 *  turned off for dictation or not: it is still that thing. */
export function entryWriting(lexicon: Lexicon, text: string): LexiconEntry | undefined {
  const key = text.toLowerCase();
  return lexicon.entries.find((e) => e.written.some((w) => w.toLowerCase() === key));
}

export function wasUndone(lexicon: Lexicon, value: string, written: string): boolean {
  return lexicon.undone.some((u) => u.value.toLowerCase() === value.toLowerCase() && u.written.toLowerCase() === written.toLowerCase());
}

// ── The fixer: what the model is asked ─────────────────────────────────────

/** One change of an edit, asked yes/no: is it a mishearing? */
export interface JudgeQuestion {
  typed: string;
  /** `typed` with this change alone made: the other changes of the edit
   *  would make the sentence read as rewritten. */
  edited: string;
  from: string;
  to: string;
  /** Where `from` is in `typed`. */
  at: number;
  /** The vocabulary entries the change touches, as the prompt names them ("" for none). */
  known: string;
}

/** Whether `word` is a name, product, brand, code or term in `text`, or an ordinary word. */
export interface NameQuestion {
  text: string;
  word: string;
}

/** A sentence to score, after a line saying the speaker often mentions `name` (a `type`). */
export interface ScoreSentence {
  name: string;
  type: string;
  text: string;
}

/** What the model named as taken back: the words, and the words that took them back. */
export interface Retraction {
  wrong: string;
  cue: string;
}

/** A loaded fixer model (fixer.ts), or a fake with scores injected (tests). */
export interface Fixer {
  /** The catalog id (models.ts FIXER_MODELS). */
  id: string;
  /** How much more weight (in nats) "yes" needs than "no" for a learn. */
  learnMargin: number;
  /** log P(yes) − log P(no) for each question, from one forward pass each. */
  judge(questions: JudgeQuestion[]): Promise<number[]>;
  /** log P(yes) − log P(no) that each word is a name in its sentence. */
  named(questions: NameQuestion[]): Promise<number[]>;
  /** log P(yes) − log P(no) that each word, on its own, is an everyday dictionary word, not only a name. */
  everyday(words: string[]): Promise<number[]>;
  /** The log-likelihood of each sentence. */
  score(sentences: ScoreSentence[]): Promise<number[]>;
  /** What the speaker took back in `text`; only asked when a cue word appears. */
  retract(text: string): Promise<Retraction[]>;
}

// ── Learning from an edit ───────────────────────────────────────────────────

/** More than this many words on either side is a rewrite, not a correction. */
const MAX_HUNK = 4;

/** The changes of an edit the fixer is asked about: both sides present,
 *  at most four words a side, and sounding alike (a word that sounds nothing
 *  like it is a changed mind, not a mishearing). Each is asked alone, in its
 *  own sentence: `typed` is that sentence (and a neighbour when it is under
 *  four words), `edited` the same with only that change made. So a long
 *  dictation stays a short prompt, and the edit's other changes do not make
 *  it read as a rewrite. */
export function questions(typed: string, edited: string, lexicon: Lexicon): JudgeQuestion[] {
  const toks = tokens(typed);
  return hunks(typed, edited)
    .filter((h) => h.from && h.to && h.from.split(" ").length <= MAX_HUNK && h.to.split(" ").length <= MAX_HUNK && soundsAlike(h.from, h.to))
    .map((h) => {
      const at = toks[h.a[0]]!.start, end = toks[h.a[1] - 1]!.end;
      const [s0, s1] = sentenceAround(typed, at, end);
      const own = typed.slice(s0, s1);
      return { typed: own, edited: own.slice(0, at - s0) + h.to + own.slice(end - s0), from: h.from, to: h.to, at: at - s0, known: knownFor(lexicon, h.from, h.to) };
    });
}

/** Where the sentence holding `at`–`end` starts and ends in `text`, with the
 *  sentence before it (else after it) when it has fewer than four words. */
function sentenceAround(text: string, at: number, end: number): [number, number] {
  const starts = [0, ...[...text.matchAll(/[.!?]+["'”’)\]]*\s+/gu)].map((m) => m.index! + m[0].length).filter((i) => i < text.length)];
  let i = starts.filter((s) => s <= at).length - 1, j = starts.filter((s) => s < end).length;
  const stop = () => starts[j] ?? text.length;
  if (tokens(text.slice(starts[i]!, stop())).length < 4) {
    if (i > 0) i--;
    else if (j < starts.length) j++;
  }
  return [starts[i]!, text.slice(0, stop()).trimEnd().length];
}

/** What an edit teaches: each change the fixer judges a mishearing, as a
 *  mapping, or as a term alone when dictation's text is a code of its own
 *  ("PH" → "P8": `term`). Either way the rewrite applies it only where the
 *  sentence reads likelier with it. Never,
 *  whatever the fixer says: a pair the user undid, a word turned off for
 *  dictation, or dictation's text when it is already a vocabulary word ("BTC"
 *  → "Bitcoin": two forms of one thing; "PH" → "P8": learning it would
 *  rewrite real uses of PH). */
export async function mishearings(typed: string, edited: string, lexicon: Lexicon, fixer: Fixer): Promise<Mishearing[]> {
  return (await assess(typed, edited, lexicon, fixer)).learned;
}

/** What an edit teaches now (`learned`, as `mishearings`), and the changes
 *  the fixer turned down that are said the same, vowels included
 *  (`saidAlike`: Etoy → Itoi, not Mark → Mike): `pending`, which
 *  dictation/correction counts and learns when the user makes the same fix
 *  again. Neither holds a pair the user undid, a word turned off for
 *  dictation or a vocabulary word on dictation's side. */
export async function assess(typed: string, edited: string, lexicon: Lexicon, fixer: Fixer): Promise<{ learned: Mishearing[]; pending: Mishearing[] }> {
  const qs = questions(typed, edited, lexicon);
  if (!qs.length) return { learned: [], pending: [] };
  // The same sounds split into words another way ("Paula Toy" → "Paul Itoi",
  // "a cross" → "across") is not put to the judge, which reads it word by
  // word as one name swapped for another (Paula → Paul) and says yes to
  // "a cross" → "across". It is asked only whether the user's words are a
  // name in the edited sentence, so "across", an ordinary word, is not learned.
  const split = qs.map(resplit);
  const judged = qs.flatMap((_, i) => (split[i] ? [] : [i]));
  const d = judged.length ? await fixer.judge(judged.map((i) => qs[i]!)) : [];
  const yes = qs.map(() => false);
  judged.forEach((i, k) => (yes[i] = (d[k] ?? -Infinity) > fixer.learnMargin));
  // What the judge turns down although it is the same spoken word is asked
  // whether the user's word is a name in the edited sentence:
  // - said the same, vowels included (`saidAlike`, not a casing alone, no
  //   code): a person's name or product respelled ("Etoy" → "Itoi",
  //   "stadium" → "Stadeum"). With the vowels kept, a different name
  //   (Mark → Mike, Jon → Jen, Michael → Michelle) never gets here;
  // - else the same consonant key, a casing change not at a sentence's start,
  //   or a code a digit off (`sameWord`): learned when, too, dictation's word
  //   is an everyday word, asked of the word alone and in lower case, so
  //   dictation's casing ("a product called Stadium") does not make it a
  //   name and "jon" → "Jen", a different person, is not learned. A code on
  //   either side ("PH" → "P8") is no person renamed: only the user's word
  //   is asked.
  // The rewrite still decides each sentence.
  const said = qs.flatMap((q, i) => (split[i] || (!yes[i] && saidName(q)) ? [i] : []));
  const alike = qs.flatMap((q, i) => (!yes[i] && !said.includes(i) && sameWord(q) ? [i] : []));
  const named = [...said, ...alike];
  if (named.length) {
    const words = alike.filter((i) => !isCode(qs[i]!.from) && !isCode(qs[i]!.to));
    const [n, e] = await Promise.all([
      fixer.named(named.map((i) => ({ text: qs[i]!.edited, word: nameWord(qs[i]!) }))),
      words.length ? fixer.everyday(words.map((i) => qs[i]!.from.toLowerCase())) : Promise.resolve([]),
    ]);
    named.forEach((i, k) => {
      const j = words.indexOf(i);
      yes[i] = (n[k] ?? -Infinity) > 0 && (j < 0 || (e[j] ?? -Infinity) > EVERYDAY_MARGIN);
    });
  }
  // A name the user capitalised: so "to" → "too" or "a cross" → "across",
  // made twice, is never learned this way.
  const waiting = qs.map((q, i) => !yes[i] && saidName(q) && UPPER.test(q.to) && !atSentenceStart(q));
  const names = await fullNames(qs.map((q, i) => (yes[i] || waiting[i] ? q : null)), lexicon, fixer);
  const pair = (q: JudgeQuestion, i: number): Mishearing => ({
    heard: q.from, written: q.to, ...(isCode(q.from) ? { term: true as const } : {}), ...(names[i] ? { name: names[i] } : {}),
  });
  const writable = (p: Mishearing) => !wasUndone(lexicon, p.heard, p.written) && !entryWriting(lexicon, p.written)?.dictationOff && !entryWriting(lexicon, p.heard);
  return {
    learned: qs.map(pair).filter((p, i) => yes[i] && writable(p)),
    pending: qs.map(pair).filter((p, i) => waiting[i] && writable(p)),
  };
}

/** For each change (null: not learned), the full name its user's words are
 *  part of in the edited sentence, or undefined. Code finds the run of
 *  capitalised words around them, two to four, with no punctuation between
 *  and no code ("Paul Itoi" in "My boss is called Paul Itoi."); the model
 *  says which are names: each word, alone and in lower case, must read as
 *  only a name (`everyday` below 0: "paul" −3, "kathryn" −11; "ask" +22,
 *  "deploy" +17), so "Ask Paul Itoi" keeps "Paul Itoi" and "Stadeum Cloud"
 *  is no person. The user's own words must be names too. Not for a code, a
 *  name turned off for dictation, or a name the user undid. */
async function fullNames(qs: (JudgeQuestion | null)[], lexicon: Lexicon, fixer: Fixer): Promise<(string | undefined)[]> {
  const runs = qs.map((q) => (q && !isCode(q.from) ? nameRun(q) : null));
  const words = [...new Set(runs.flatMap((r) => r?.words.map(bare) ?? []))];
  if (!words.length) return qs.map(() => undefined);
  const e = await fixer.everyday(words);
  const name = (w: string) => (e[words.indexOf(bare(w))] ?? Infinity) < 0;
  return runs.map((r, i) => {
    if (!r || !r.words.slice(r.from, r.to).every(name)) return undefined;
    let a = r.from, b = r.to;
    while (a > 0 && name(r.words[a - 1]!)) a--;
    while (b < r.words.length && name(r.words[b]!)) b++;
    if (b - a < 2) return undefined;
    const full = r.words.slice(a, b).map((w) => w.replace(/['’]s$/u, "")).join(" ");
    return entryWriting(lexicon, full)?.dictationOff || wasUndone(lexicon, qs[i]!.from, full) ? undefined : full;
  });
}

/** What the name question asks of a change: the capitalised words around the
 *  user's, so a surname is asked as the full name it is part of ("Paul Itoi"
 *  in "My boss is called Paul Itoi.": 11.3 on the 1.7B, "Itoi" alone −1.3),
 *  less a word beginning the sentence that is not the user's ("Ask"). */
function nameWord(q: JudgeQuestion): string {
  const r = nameRun(q);
  if (!r) return q.to;
  return (r.from > 0 && SENTENCE_START.test(q.edited.slice(0, r.at)) ? r.words.slice(1) : r.words).join(" ");
}

/** A run's word as `everyday` is asked it: lower case, without a possessive. */
const bare = (w: string) => w.replace(/['’]s$/u, "").toLowerCase();

/** The capitalised words around a change's user's words in its edited
 *  sentence (at most four, with them), which of the run they are, and where
 *  it starts. */
function nameRun(q: JudgeQuestion): { words: string[]; from: number; to: number; at: number } | null {
  const MAX = 4;
  const toks = tokens(q.edited);
  const end = q.at + q.to.length;
  const own = toks.flatMap((t, i) => (t.start >= q.at && t.end <= end ? [i] : []));
  if (!own.length) return null;
  const capital = (i: number) => {
    const w = toks[i]!.core;
    return UPPER.test(w[0]!) && /\p{Ll}/u.test(w) && letters(w).length >= 2 && !isCode(w);
  };
  let a = own[0]!, b = own.at(-1)! + 1;
  if (!own.every(capital) || !contiguous(toks, a, b - a)) return null;
  while (a > 0 && b - a < MAX && capital(a - 1) && contiguous(toks, a - 1, 2)) a--;
  while (b < toks.length && b - a < MAX && capital(b) && contiguous(toks, b - 1, 2)) b++;
  if (b - a < 2) return null;
  return { words: toks.slice(a, b).map((t) => t.core), from: own[0]! - a, to: own.at(-1)! + 1 - a, at: toks[a]!.start };
}

/** Said the same, vowels included, spelled otherwise (not a casing alone), and no code. */
function saidName(q: JudgeQuestion): boolean {
  return letters(q.from) !== letters(q.to) && !isCode(q.from) && !isCode(q.to) && saidAlike(q.from, q.to);
}

/** Whether the change begins its sentence, where a capital says nothing. */
function atSentenceStart(q: JudgeQuestion): boolean {
  return SENTENCE_START.test(q.edited.slice(0, q.at));
}

/** The same sounds, vowels included, in words split another way: more than
 *  one word on a side, the words not one for one ("Paula Toy" / "Paul
 *  Itoi": "paulatoi" and "paulitoi"; "a cross" / "across"). Code only names
 *  the change; whether it is a name is the model's. */
function resplit(q: JudgeQuestion): boolean {
  if (isCode(q.from) || isCode(q.to)) return false;
  const a = q.from.split(" "), b = q.to.split(" ");
  if (a.length < 2 && b.length < 2) return false;
  if (a.length === b.length && a.every((w, i) => saidKey(w) === saidKey(b[i]!))) return false;
  return saidAlike(q.from, q.to);
}

/** How surely (in nats) dictation's word must read as an everyday word for a
 *  same-sounding change to be learned: on the 1.7B "stadium", "peel", "hive"
 *  read so by 17 to 22, first names ("jon", "michael", "catherine") as names
 *  by 7 to 16. */
const EVERYDAY_MARGIN = 2;

/** The same spoken word written another way: the same sound key (a casing
 *  change too, unless it begins a sentence), or a code a digit off. */
function sameWord(q: JudgeQuestion): boolean {
  if (nearCode(q.from, letters(q.from), q.to, letters(q.to))) return true;
  if (soundKey(q.from) !== soundKey(q.to)) return false;
  if (letters(q.from) !== letters(q.to)) return true;
  const at = find(q.edited, q.to);
  return at > 0 && !SENTENCE_START.test(q.edited.slice(0, at));
}

/** The lexicon entries a change touches, as the judge's prompt names them:
 *  so "BTC" → "Bitcoin" reads as one thing, and an off word as off. */
export function knownFor(lexicon: Lexicon, from: string, to: string): string {
  const near = (s: string, e: LexiconEntry) => !!s && [...e.written, ...e.heard.map((h) => h.value)].some((w) => letters(w) === letters(s));
  return lexicon.entries.filter((e) => near(from, e) || near(to, e))
    .map((e) => `${e.written.join(", ")}${e.written.length > 1 ? " (same thing)" : ""}${e.dictationOff ? " (turned off for dictation)" : ""}`)
    .join("; ");
}

// ── The rewrite ─────────────────────────────────────────────────────────────

/** An edit of a transcript: `from` at offset `at` becomes `to`. The offset
 *  matters: `from` alone is ambiguous when a word repeats. */
export interface Edit {
  from: string;
  to: string;
  at: number;
}

/** A span of the transcript that may be a vocabulary word. */
export interface Candidate {
  span: string;
  at: number;
  written: string;
  type: string;
  /** The span is a mishearing the user taught, exactly. */
  heardBefore: boolean;
}

/** What dictation's text becomes with the fixer: vocabulary words where the
 *  model reads them likelier (by more than `margin` nats), fillers, doubled
 *  words and taken-back phrases removed. `changes` lists every edit, in order. */
export async function rewrite(text: string, lexicon: Lexicon, fixer: Fixer, margin = 0): Promise<{ text: string; changes: Change[] }> {
  // Each candidate in up to three readings: with the word, as heard, and as
  // heard with the span's own capitals (so "tory" in lower case is no
  // evidence for Tauri). All start with a capital, so "Peel the oranges" is
  // no evidence for Peel.
  const readings = recall(text, lexicon).map((c) => {
    const edit = { from: c.span, to: c.written, at: c.at };
    const heard = [text];
    if (letters(c.span) !== letters(c.written)) heard.push(applyEdits(text, [{ ...edit, to: titleCase(c.span) }]));
    return {
      edit, sameSound: sameSound(c.span, c.written),
      code: isCode(c.span) && nearCode(c.span, letters(c.span), c.written, letters(c.written)),
      sentences: [applyEdits(text, [edit]), ...heard].map((s) => ({ name: c.written, type: c.type, text: capitalised(s) })),
    };
  });
  const scores = readings.length ? await fixer.score(readings.flatMap((r) => r.sentences)) : [];
  let k = 0;
  const scored: (Edit & { d: number })[] = [];
  for (const r of readings) {
    const s = scores.slice(k, (k += r.sentences.length));
    const d = (s[0] ?? -Infinity) - Math.max(...s.slice(1));
    if (d > margin + (r.sameSound ? SAME_SOUND_MARGIN : 0) + (r.code ? CODE_MARGIN : 0)) scored.push({ ...r.edit, d });
  }
  // Where two words claim the same span, the likelier.
  const vocab: Edit[] = scored.filter((x) => !scored.some((y) => y !== x && overlap(x, y) && y.d > x.d)).map(({ d: _, ...e }) => e);
  const removals = fillers(text);
  if (TAKE_BACK.test(text)) {
    for (const r of await fixer.retract(text)) {
      const e = retraction(text, r.wrong, r.cue);
      if (e) removals.push(e);
    }
  }
  return finish(text, [...removals, ...vocab]);
}

/** How much likelier (in nats) a sentence must read with a vocabulary word
 *  than as heard when the heard text is an ordinary word that sounds just
 *  like it ("stadium" for Stadeum, "tory" for Tauri). The sound is then no
 *  evidence either way and the scoring line, which names the word, favours
 *  it: on the 1.7B "we watched the game at the stadium" reads 3.9 nats
 *  likelier as Stadeum, "open it in stadium" 5.8 to 7.5. */
export const SAME_SOUND_MARGIN = 5;

/** Heard in lower case (an ordinary word, not a name dictation already
 *  capitalised), spelled otherwise, with the same sound key. */
function sameSound(span: string, written: string): boolean {
  return !UPPER.test(span) && letters(span) !== letters(written) && soundKey(span) === soundKey(written);
}

/** How much likelier (in nats) a sentence must read with a code than with
 *  the code dictation wrote one character off ("PH" for P8): "the PH of the
 *  water is high" reads up to 0.3 nats likelier as P8 on the 1.7B (Kroko
 *  writes pH as PH), "send PH now" 6.6, "check the PH level" 4.3. Spelled-out
 *  forms ("P H", "p eight") are no code of their own and need none. */
export const CODE_MARGIN = 2;

/** With no fixer: fillers and doubled words by rule, and what the user
 *  taught, exactly — a learned `heard` value of two or more words, as whole
 *  words, never across punctuation, the longest first. A one-word mishearing
 *  ("fix" for Sphinx) is an everyday word elsewhere: only the fixer, reading
 *  the sentence, can tell, so without it it is left as heard. */
export function heardOnly(text: string, lexicon: Lexicon): { text: string; changes: Change[] } {
  const edits = learnedEdits(text, lexicon);
  const removals = fillers(text);
  // Spacing is tidied only after a removal; a replacement alone leaves the text as it was around it.
  return finish(text, [...removals, ...edits], removals.length > 0);
}

/** One taught mishearing pair: `heard` becomes `written`. */
export interface LingoPair {
  heard: string;
  written: string;
}

export interface LingoMatchOptions {
  /** Also apply single-word pairs (default false: two words or more). */
  oneWord?: boolean;
  /** Skip fenced code blocks, inline code, URLs, and slash-separated paths. */
  skipCodeAndUrls?: boolean;
}

/** Pre-compiled, deterministic Lingo matcher indexed by first word (longest
 *  phrase first), running in O(message words) time with zero allocations of
 *  the vocabulary table per call. */
export interface LingoMatcher {
  match(text: string, opts?: LingoMatchOptions): Edit[];
}

interface CompiledPair {
  keys: string[];
  written: string;
}

/** Compiles taught `(heard, written)` pairs into an O(message words) matcher
 *  indexed by first word (lowercase), sorted longest-phrase first. Pairs with
 *  no letters or digits ("&") are ignored. */
export function compileLingoMatcher(pairs: ReadonlyArray<LingoPair>): LingoMatcher {
  const byFirst = new Map<string, CompiledPair[]>();
  for (const p of pairs) {
    const keys = tokens(p.heard).map((t) => t.core.toLowerCase());
    if (!keys.length) continue;
    const first = keys[0]!;
    const bucket = byFirst.get(first);
    if (bucket) bucket.push({ keys, written: p.written });
    else byFirst.set(first, [{ keys, written: p.written }]);
  }
  for (const bucket of byFirst.values()) {
    bucket.sort((a, b) => b.keys.length - a.keys.length);
  }
  return {
    match(text: string, opts: LingoMatchOptions = {}): Edit[] {
      if (!text || !byFirst.size) return [];
      const toks = tokens(text);
      if (!toks.length) return [];
      const minLen = opts.oneWord ? 1 : 2;
      let excluded: boolean[] | null = null;
      if (opts.skipCodeAndUrls) {
        const spans = excludedSpans(text);
        excluded = toks.map((t) => t.hasSlash || spans.some(([s, e]) => t.start < e && t.end > s));
      }
      const edits: Edit[] = [];
      for (let i = 0; i < toks.length; i++) {
        if (excluded?.[i]) continue;
        const bucket = byFirst.get(toks[i]!.core.toLowerCase());
        if (!bucket) continue;
        const p = bucket.find((cand) => {
          const len = cand.keys.length;
          if (len < minLen || i + len > toks.length) return false;
          if (excluded) {
            for (let j = 1; j < len; j++) if (excluded[i + j]) return false;
          }
          if (!contiguous(toks, i, len)) return false;
          for (let j = 1; j < len; j++) if (toks[i + j]!.core.toLowerCase() !== cand.keys[j]) return false;
          return true;
        });
        if (!p) continue;
        const from = text.slice(toks[i]!.start, toks[i + p.keys.length - 1]!.end);
        if (from !== p.written) edits.push({ from, to: p.written, at: toks[i]!.start });
        i += p.keys.length - 1;
      }
      return edits;
    },
  };
}

/** Character spans `[start, end)` in `text` that must never be rewritten:
 *  fenced code blocks (``` / ~~~), inline code (`...`), and URLs. */
function excludedSpans(text: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    // 1. Fenced code block at start of line: optional spaces/tabs, then 3+ ` or ~.
    if (i === 0 || text[i - 1] === "\n") {
      let j = i;
      while (j < n && (text[j] === " " || text[j] === "\t")) j++;
      const ch = text[j];
      if (ch === "`" || ch === "~") {
        let k = j;
        while (k < n && text[k] === ch) k++;
        const len = k - j;
        if (len >= 3) {
          const lineEnd = text.indexOf("\n", k);
          if (lineEnd === -1) {
            const closeIdx = text.indexOf(ch.repeat(len), k);
            if (closeIdx >= 0) {
              spans.push([j, closeIdx + len]);
              i = closeIdx + len;
              continue;
            }
            spans.push([j, n]);
            break;
          }
          let pos = lineEnd + 1;
          let closed = -1;
          while (pos < n) {
            let p = pos;
            while (p < n && (text[p] === " " || text[p] === "\t")) p++;
            let c = p;
            while (c < n && text[c] === ch) c++;
            if (c - p >= len) {
              let tail = c;
              while (tail < n && (text[tail] === " " || text[tail] === "\t" || text[tail] === "\r")) tail++;
              if (tail === n || text[tail] === "\n") {
                closed = tail;
                break;
              }
            }
            const nextNl = text.indexOf("\n", pos);
            if (nextNl === -1) break;
            pos = nextNl + 1;
          }
          const end = closed >= 0 ? closed : n;
          spans.push([j, end]);
          i = end;
          continue;
        }
      }
    }
    // 2. Inline code span: 1+ backticks matched by the exact same count.
    if (text[i] === "`") {
      let k = i;
      while (k < n && text[k] === "`") k++;
      const ticks = k - i;
      let p = k;
      let found = -1;
      while (p < n) {
        if (text[p] === "`") {
          let e = p;
          while (e < n && text[e] === "`") e++;
          if (e - p === ticks) {
            found = e;
            break;
          }
          p = e;
        } else {
          p++;
        }
      }
      if (found >= 0) {
        spans.push([i, found]);
        i = found;
        continue;
      }
      i = k;
      continue;
    }
    i++;
  }
  // 3. URLs (http/https/ftp/file/mailto/www).
  for (const m of text.matchAll(/(?:https?|ftp|file):\/\/\S+|mailto:\S+|www\.\S+/gi)) {
    spans.push([m.index!, m.index! + m[0].length]);
  }
  return spans;
}

/** `heardOnly`'s vocabulary half: the learned mishearings found exactly in
 *  `text`, each an edit to how its word is written — whole words, case
 *  aside, never across punctuation; at each word the longest that starts
 *  there, none overlapping; text already written so is no edit. Of two or
 *  more words unless the caller asks for one-word pairs too (`oneWord`):
 *  lingo/correct, on a server where every pair was entered by a person,
 *  never dictation, which types anywhere. No fillers, no tidying. */
export function learnedEdits(text: string, lexicon: Lexicon, opts: LingoMatchOptions = {}): Edit[] {
  const pairs: LingoPair[] = lexicon.entries
    .filter((e) => !e.dictationOff)
    .flatMap((e) => e.heard.map((h) => ({ heard: h.value, written: h.form ?? e.name })));
  return compileLingoMatcher(pairs).match(text, opts);
}

/** Applies the edits that do not overlap an earlier one; the changes in text
 *  order. A removal leaves spacing and punctuation to tidy. */
function finish(text: string, all: Edit[], tidying = true): { text: string; changes: Change[] } {
  const edits = all.filter((x, i) => !all.slice(0, i).some((y) => overlap(x, y))).sort((a, b) => a.at - b.at);
  if (!edits.length) return { text, changes: [] };
  return { text: applyEdits(text, edits, tidying), changes: edits.map((e) => ({ heard: e.from, written: e.to, at: e.at })) };
}

// ── Recall: candidate vocabulary spans in a transcript ─────────────────────

const MAX_CANDIDATES = 8;

/** Fuzzy + sound-alike match of the transcript's 1–3-word spans against
 *  every entry's heard values and written forms (not one turned off). It
 *  finds; it never decides. Where spans for one word overlap, the better
 *  match wins (an exact past mishearing, then the same letters or sounds,
 *  then near), then the shortest ("stack work", not "the stack work"). */
export function recall(text: string, lexicon: Lexicon): Candidate[] {
  const toks = tokens(text);
  // Each key's forms once, not once per span: the lexicon is every entity the memory knows.
  const keys: { key: string; written: string; heard: boolean; type: string; lk: string; kk: string; said: string; person?: string }[] = [];
  const key = (k: string, written: string, heard: boolean, type: string, person?: string) =>
    keys.push({ key: k.toLowerCase(), written, heard, type, lk: letters(k), kk: soundKey(k), said: spoken(k), ...(person ? { person } : {}) });
  for (const e of lexicon.entries) {
    if (e.dictationOff) continue;
    for (const w of e.written) key(w, w, false, e.type, e.type === lexicon.personType ? fullName(w) : undefined);
    for (const h of e.heard) key(h.value, h.form ?? e.name, true, e.type);
  }
  const found: (Candidate & { score: number })[] = [];
  for (let i = 0; i < toks.length; i++) {
    for (let n = 1; n <= 3 && i + n <= toks.length; n++) {
      // Not across punctuation: "a stack. Work" is not "stack work".
      if (!contiguous(toks, i, n)) break;
      const span = text.slice(toks[i]!.start, toks[i + n - 1]!.end);
      const ls = letters(span);
      if (ls.length < 2) continue;
      const lower = span.toLowerCase(), sk = soundKey(span), said = spoken(span), heardAs = wholeSound(span);
      // A written form with a plural or possessive ending ("Stakwork's") is that word, already right.
      const stem = lower.replace(/['’]?s$/, "");
      for (const k of keys) {
        if (span === k.written || (stem !== lower && stem === k.written.toLowerCase())) continue;
        const { lk, kk } = k;
        const long = Math.max(ls.length, lk.length);
        // 3: heard exactly so before; 2: the same letters or sounds; 1: near.
        const score =
          k.heard && lower === k.key ? 3
          : ls === lk || (sk.length >= 3 && sk === kk) || (said === k.said && said.includes(" ")) ? 2
          : (long >= 6 && distance(ls, lk) * 4 <= long) || (sk.length >= 6 && distance(sk, kk) <= 1) || (!k.heard && nearCode(span, ls, k.written, lk))
            || (!!k.person && saidAsName(heardAs, k.person)) ? 1
          : 0;
        if (!score) continue;
        const at = toks[i]!.start;
        const seen = found.find((f) => f.at === at && f.span === span && f.written === k.written);
        if (seen) (seen.score = Math.max(seen.score, score)), (seen.heardBefore ||= score === 3);
        else found.push({ span, at, written: k.written, type: k.type, heardBefore: score === 3, score });
      }
    }
  }
  const better = (g: { score: number; span: string }, f: { score: number; span: string }) => g.score > f.score || (g.score === f.score && g.span.length < f.span.length);
  return found
    .filter((f) => !found.some((g) => g !== f && g.written === f.written && overlap(g, f) && better(g, f)))
    .slice(0, MAX_CANDIDATES)
    .map(({ score: _, ...c }) => c);
}

/** How far, relative to its length, a span's whole sound may be from a
 *  person's full name to be offered for it (`saidAsName`): chosen on the
 *  eval (plans/dictation-models.md, "The full name, kept and recalled"). */
const NAME_SOUND_DISTANCE = 0.25;

/** A person's full name of two or more words as one run of sounds
 *  (`wholeSound`); a one-word name, or one with a code or number, is not
 *  matched this way. */
function fullName(written: string): string | undefined {
  const words = tokens(written).map((t) => t.core);
  return words.length < 2 || words.some((w) => isCode(w) || NUMBER.test(w)) ? undefined : wholeSound(written);
}

/** How a span is said as a whole: `saidKey`, spaces counting for nothing and
 *  a doubled sound across words as one ("Paul Latoy" paulatoi). */
const wholeSound = (text: string) => saidKey(text).replace(/(.)\1+/g, "$1");

/** Whether a span's whole sound could be a person's full name: within
 *  `NAME_SOUND_DISTANCE` of the name's, by edit distance over the longer
 *  ("Paul Attoy", "Paula Toy", "Call itoy" for Paul Itoi). However the
 *  sounds are split into words. Only for a name of two or more words: a near
 *  one-word match is where Mark → Mike comes from. It finds; the rewrite
 *  decides in context. */
function saidAsName(heard: string, name: string): boolean {
  return distance(heard, name) <= NAME_SOUND_DISTANCE * Math.max(heard.length, name.length);
}

/** Two codes of the same length one character apart, a letter for a digit
 *  ("PH" or "P H" for P8, "AC" for A6): dictation writes a digit's name as a
 *  letter that sounds like it. Not two letters ("API" is not "KPI"). */
function nearCode(span: string, ls: string, written: string, lk: string): boolean {
  if (ls.length < 2 || ls.length > 5 || ls.length !== lk.length || !codeLike(span) || !codeLike(written)) return false;
  const off = [...ls].flatMap((c, i) => (c === lk[i] ? [] : [[c, lk[i]!]]));
  return off.length === 1 && NUMBER.test(off[0]![0]!) !== NUMBER.test(off[0]![1]!);
}

/** Each word a single character or holding a capital or a digit: "PH", "P H", "pH", "P8"; not "an". */
function codeLike(text: string): boolean {
  return tokens(text).every((t) => [...t.core].length === 1 || UPPER.test(t.core) || NUMBER.test(t.core));
}

// ── Removals: fillers, doubled words, a phrase taken back ──────────────────

const FILLERS = new Set(["um", "uh", "er", "erm", "uhm", "umm", "uhh", "hmm"]);
/** Words a speaker can mean twice: "I know that that is", "she had had". */
const DOUBLE_OK = new Set(["that", "had", "is", "do", "very", "really", "so", "no", "bye"]);

/** Fillers, with the commas that set them off ("is, um, really" → "is
 *  really"; "the plan, um." → "the plan."), and the first of a word said
 *  twice in a row. */
export function fillers(text: string): Edit[] {
  const toks = tokens(text);
  const out: Edit[] = [];
  toks.forEach((t, i) => {
    const key = t.core.toLowerCase();
    if (FILLERS.has(key)) {
      // A comma after it goes with it; a sentence's end stays. A comma before
      // goes too, unless a filler before it already took it ("um, uh, so").
      const prev = toks[i - 1];
      const at = prev?.trail === "," && !t.lead && !FILLERS.has(prev.core.toLowerCase()) ? prev.end : t.start;
      const end = t.end + (/^[,;:]*$/.test(t.trail) ? t.trail.length : 0);
      out.push({ from: text.slice(at, end), to: "", at });
    } else if (i + 1 < toks.length && toks[i + 1]!.core.toLowerCase() === key && !t.trail && !toks[i + 1]!.lead && !DOUBLE_OK.has(key)) out.push({ from: t.core, to: "", at: t.start });
  });
  return out;
}

/** A phrase that may take back what came before it: only then is the fixer asked. */
export const TAKE_BACK = /(?:,|\b)\s*(?:no|sorry|I mean|actually|wait|or rather|scratch that)\s*,?\s/i;

/** The span a take-back removes: from the wrong words through the cue and
 *  the punctuation after it; null unless the cue follows the wrong words
 *  with only punctuation and spaces between. */
export function retraction(text: string, wrong: string, cue: string): Edit | null {
  wrong = wrong.trim();
  cue = cue.trim();
  if (!wrong || !cue) return null;
  const at = find(text, wrong);
  if (at < 0) return null;
  const rest = text.slice(at + wrong.length);
  const c = find(rest, cue);
  if (c < 0 || /[\p{L}\p{N}]/u.test(rest.slice(0, c))) return null;
  let end = at + wrong.length + c + cue.length;
  while (end < text.length && /[,;:.!?]/.test(text[end]!)) end++;
  return { from: text.slice(at, end), to: "", at };
}

// ── Applying edits ──────────────────────────────────────────────────────────

/** Formats a Lingo replacement with an inline footnote showing what the user
 *  originally typed, for model prompts (never plain transcripts). */
export function formatLingoFootnote(written: string, heard: string): string {
  return `${written} (autocorrection, user originally typed: ${heard})`;
}

/** Maps replacement edits so each renders with an inline autocorrection
 *  footnote (`<written> (autocorrection, user originally typed: <heard>)`).
 *  Removals (`to === ""`) are left unchanged. */
export function footnoteEdits(edits: ReadonlyArray<Edit>): Edit[] {
  return edits.map((e) => (e.to ? { ...e, to: formatLingoFootnote(e.to, e.from) } : e));
}

/** Applies edits at their offsets in `text` (right to left, so each offset
 *  holds), then tidies the spacing and punctuation a removal leaves. A
 *  removal that began a sentence (at the start, or after . ? !) leaves the
 *  word after it to begin it: "team? Um, about" → "team? About". */
export function applyEdits(text: string, edits: Edit[], tidying = true): string {
  let out = text;
  for (const e of [...edits].sort((a, b) => b.at - a.at)) {
    // Right to left: what precedes `e.at` is still the text as heard.
    const before = out.slice(0, e.at), after = out.slice(e.at + e.from.length);
    out = before + e.to + (!e.to && SENTENCE_START.test(before) ? capitalisedWord(after) : after);
  }
  return tidying ? tidy(out) : out;
}

/** The text before a sentence's first word: nothing, or an end mark, then space or an opening quote. */
const SENTENCE_START = /(?:^|[.!?])[\s"'“‘(]*$/u;

/** `t` with its first word capitalised when it is all lower case ("about";
 *  not "iPhone", not "3"). */
function capitalisedWord(t: string): string {
  return t.replace(/^([^\p{L}\p{N}]*)(\p{Ll})(\S*)/u, (all, lead: string, first: string, rest: string) => (/\p{Lu}/u.test(rest) ? all : lead + first.toUpperCase() + rest));
}

function tidy(out: string): string {
  return out.replace(/[ \t]+/g, " ").replace(/\s+([,.!?;:])/g, "$1").replace(/([,;:])(?:\s*[,;:])+/g, "$1").replace(/([,;:])([.!?])/g, "$2").replace(/^[\s,;:]+/, "").trim();
}

const width = (x: { from?: string; span?: string }) => (x.from ?? x.span ?? "").length;
const overlap = (x: { at: number; from?: string; span?: string }, y: { at: number; from?: string; span?: string }) =>
  x.at < y.at + width(y) && y.at < x.at + width(x);
const capitalised = (t: string) => t.replace(/\p{L}/u, (ch) => ch.toUpperCase());
const titleCase = (t: string) => t.replace(/\p{L}+/gu, (w) => w[0]!.toUpperCase() + w.slice(1));
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where `needle` occurs in `text` as whole words, case-insensitively. */
function find(text: string, needle: string): number {
  const m = new RegExp(`(?<![\\p{L}\\p{N}])${esc(needle)}(?![\\p{L}\\p{N}])`, "iu").exec(text);
  return m ? m.index : -1;
}

// ── Sounding alike ──────────────────────────────────────────────────────────

const LETTER_NAMES: Record<string, string> = {
  a: "ay", b: "bee", c: "see", d: "dee", e: "ee", f: "eff", g: "gee", h: "aitch", i: "eye", j: "jay", k: "kay", l: "el", m: "em",
  n: "en", o: "oh", p: "pee", q: "cue", r: "ar", s: "ess", t: "tee", u: "you", v: "vee", w: "double you", x: "ex", y: "why", z: "zed",
};
const DIGIT_NAMES: Record<string, string> = { 0: "zero", 1: "one", 2: "two", 3: "three", 4: "four", 5: "five", 6: "six", 7: "seven", 8: "eight", 9: "nine" };

/** How it is said: the letters and digits of a code by name ("P8" → "pee eight"), words as they are. */
export function spoken(text: string): string {
  return tokens(text).flatMap((t) => {
    if (!spelt(t.core)) return [t.core.toLowerCase()];
    return [...t.core].map((c) => c.toLowerCase()).map((c) => DIGIT_NAMES[c] ?? LETTER_NAMES[c] ?? c);
  }).join(" ");
}

/** Said letter by letter: one character, anything with a digit, or up to five capitals. */
function spelt(word: string): boolean {
  const core = [...word];
  return core.length === 1 || core.some((c) => NUMBER.test(c)) || (core.length <= 5 && core.every((c) => UPPER.test(c) || NUMBER.test(c)));
}

/** One word of two or more characters said letter by letter: a code ("PH", "P8"). */
export function isCode(text: string): boolean {
  const t = tokens(text);
  return t.length === 1 && [...t[0]!.core].length >= 2 && spelt(t[0]!.core);
}

/** A crude sound key: the consonant skeleton after common spelling merges ("stack work", "Stakwork" → stkwrk). */
export function soundKey(text: string): string {
  let s = letters(text).replace(/\d/g, (d) => DIGIT_NAMES[d] ?? d);
  if (!s) return "";
  s = s.replace(/ph/g, "f").replace(/ck/g, "k").replace(/c(?=[eiy])/g, "s").replace(/c/g, "k").replace(/q/g, "k").replace(/x/g, "ks").replace(/z/g, "s").replace(/gh/g, "");
  s = s[0] + s.slice(1).replace(/[aeiouyhw]/g, "");
  return s.replace(/(.)\1+/g, "$1");
}

/** Whether two spellings could be one sound: their letters, sound keys or
 *  spelled-out sounds within 40% of each other. A different first vowel
 *  counts for nothing ("Etoy" / "Itoi", "Ellen" / "Allen": the sound key
 *  keeps a word's first letter, so on a short key that one letter was 50%).
 *  Lenient: it gates what the fixer is asked; it decides nothing. */
export function soundsAlike(a: string, b: string): boolean {
  const near = (x: string, y: string) => !!x && !!y && distance(x, y) <= 0.4 * Math.max(x.length, y.length);
  const vowelLed = (k: string) => k.replace(/^[aeiouy]/, "a");
  const forms = (t: string) => [letters(t), soundKey(t), vowelLed(soundKey(t)), letters(spoken(t)), soundKey(spoken(t))];
  const fa = forms(a), fb = forms(b);
  return fa.some((x) => fb.some((y) => near(x, y)));
}

/** How a word is said, vowels kept: the strict sound form behind `saidAlike`.
 *  Per word, then joined (spaces count for nothing: "Paula Toy" and "Paul
 *  Itoi" are one run of sounds):
 *  - a silent final e goes (after a consonant other than s, in a word with
 *    two other vowel sounds: Katherine, Michelle; not Mike, Anne, Louise);
 *  - a final ee, ea, ey, ie or y is "i" (Lindsey, Zoey); ee is "i" anywhere;
 *  - a leading e, i or y before a consonant is "i" (Etoy, Ellen, Yvonne);
 *  - y is "i" but at a word's start or between vowels (Bryan, toy: so oy
 *    is oi; not Yara, Maya);
 *  - ph is f, ck and c (not before e, i, y) are k, c before e, i, y is s,
 *    q is k, x is ks, z is s, gh is silent; ch, sh and th are a sound each;
 *  - an h after a vowel and not before one is silent (Sarah, John);
 *  - a doubled letter is one (Phillip, Allen). */
export function saidKey(text: string): string {
  return tokens(text).map((t) => {
    let w = letters(t.core);
    if (/[^aeiouys]e$/.test(w) && (w.slice(0, -1).match(/[aeiouy]+/g)?.length ?? 0) >= 2) w = w.slice(0, -1);
    w = w.replace(/(?:ee|ea|ey|ie|y)$/, "i").replace(/ee/g, "i").replace(/^[eiy](?=[^aeiouy])/, "i").replace(/(?<=[^aeiou])y|y(?![aeiou])/g, "i");
    w = w.replace(/ph/g, "f").replace(/ch/g, "ç").replace(/sh/g, "š").replace(/th/g, "θ").replace(/ck/g, "k").replace(/c(?=[eiy])/g, "s").replace(/c/g, "k")
      .replace(/q/g, "k").replace(/x/g, "ks").replace(/z/g, "s").replace(/gh/g, "");
    w = w.replace(/([aeiou])h(?![aeiou])/g, "$1");
    return w.replace(/(.)\1+/g, "$1");
  }).join("");
}

/** Said the same, vowels included: the same `saidKey`, or, on a long one
 *  (seven sounds or more), one edit apart with the same ending (both end in
 *  the same vowel, or both in a consonant: Robert / Roberta, Christina /
 *  Christine and Antonio / Antonia differ in a final vowel, which is what
 *  makes two names of one root). Strict: it is the bar for learning a
 *  change the judge turned down because the user made it again
 *  (dictation/correction), so Mark / Mike, Jon / Jen and Michael / Michelle
 *  never meet it. */
export function saidAlike(a: string, b: string): boolean {
  const x = saidKey(a), y = saidKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const end = (k: string) => (/[aeiou]$/.test(k) ? k.at(-1) : "consonant");
  return Math.max(x.length, y.length) >= 7 && distance(x, y) === 1 && end(x) === end(y);
}

/** Letters and digits only, lowercased. */
export function letters(text: string): string {
  return [...text.toLowerCase()].filter(isPart).join("");
}

/** Edit distance, by character. */
export function distance(a: string, b: string): number {
  const x = [...a], y = [...b];
  const row = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= y.length; j++) {
      const current = row[j]!;
      row[j] = x[i - 1] === y[j - 1] ? previous : Math.min(previous, row[j]!, row[j - 1]!) + 1;
      previous = current;
    }
  }
  return row[y.length]!;
}

// ── Diffing ─────────────────────────────────────────────────────────────────

/** One run of changed words: `from` in the first text, `to` in the second. */
export interface Hunk {
  from: string;
  to: string;
  /** The run's token range in the first text. */
  a: [number, number];
}

/** Word-level differences between two texts, punctuation aside, compared as
 *  written (a casing fix is a change). */
export function hunks(from: string, to: string): Hunk[] {
  const a = tokens(from).map((t) => t.core), b = tokens(to).map((t) => t.core);
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  const out: Hunk[] = [];
  let i = 0, j = 0, ai = -1, bj = -1;
  const close = () => {
    if (ai >= 0) out.push({ from: a.slice(ai, i).join(" "), to: b.slice(bj, j).join(" "), a: [ai, i] });
    ai = bj = -1;
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      close();
      i++;
      j++;
    } else {
      if (ai < 0) (ai = i), (bj = j);
      if (j < b.length && (i === a.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) j++;
      else i++;
    }
  }
  close();
  return out;
}

// ── Text as words ───────────────────────────────────────────────────────────

// Marks too: a vowel sign or accent belongs to its letter.
const PART = /[\p{L}\p{M}\p{N}]/u;
const UPPER = /\p{Lu}/u;
const NUMBER = /\p{N}/u;
const isPart = (c: string) => PART.test(c);

/** A word of a text: its core (from its first letter or digit to its last)
 *  at `start`–`end`, and the punctuation around it. */
interface Token {
  core: string;
  start: number;
  end: number;
  lead: string;
  trail: string;
  hasSlash: boolean;
}

/** The whitespace-separated words of a text that hold a letter or digit. */
function tokens(text: string): Token[] {
  const out: Token[] = [];
  for (const m of text.matchAll(/\S+/g)) {
    const chars = [...m[0]];
    const first = chars.findIndex(isPart);
    if (first < 0) continue;
    let last = chars.length - 1;
    while (!isPart(chars[last]!)) last--;
    const lead = chars.slice(0, first).join(""), core = chars.slice(first, last + 1).join("");
    const start = m.index! + lead.length;
    out.push({ core, start, end: start + core.length, lead, trail: chars.slice(last + 1).join(""), hasSlash: m[0].includes("/") });
  }
  return out;
}

/** Whether `n` tokens from `i` run on without punctuation between them. */
function contiguous(toks: Token[], i: number, n: number): boolean {
  for (let k = i; k < i + n - 1; k++) if (toks[k]!.trail || toks[k + 1]!.lead) return false;
  return true;
}

// ── Unknown-term filtering ──────────────────────────────────────────────────

/** An unfamiliar or out-of-context term flagged by the assistant on a human turn. */
export interface UnknownTerm {
  word: string;
  suggestion?: string;
}

const URL_LIKE = /(?:https?|ftp|file):\/\/|mailto:|www\./i;

/** Whether `word` appears at least once in `prompt` outside fenced code blocks,
 *  inline code spans, URLs, and slash-separated paths. */
export function appearsOutsideCodeAndUrls(prompt: string, word: string): boolean {
  const trimmed = word.trim();
  if (!trimmed || !prompt) return false;
  if (trimmed.includes("`") || trimmed.includes("/") || URL_LIKE.test(trimmed)) return false;
  const keys = tokens(trimmed).map((t) => t.core.toLowerCase());
  if (!keys.length) return false;
  const toks = tokens(prompt);
  if (!toks.length) return false;
  const spans = excludedSpans(prompt);
  const excluded = toks.map((t) => t.hasSlash || spans.some(([s, e]) => t.start < e && t.end > s));
  for (let i = 0; i <= toks.length - keys.length; i++) {
    if (excluded[i]) continue;
    let ok = true;
    for (let j = 0; j < keys.length; j++) {
      if (excluded[i + j]) {
        ok = false;
        break;
      }
      const core = toks[i + j]!.core.toLowerCase();
      const match = core === keys[j] || (keys.length === 1 && core.replace(/['’]s$/, "") === keys[j]);
      if (!match) {
        ok = false;
        break;
      }
    }
    if (ok && contiguous(toks, i, keys.length)) return true;
  }
  return false;
}

/** Filters candidate unknown terms for a human turn: drops empty/duplicate entries,
 *  terms already in the live Lingo vocabulary (case-insensitive), and terms that
 *  do not appear outside code/URLs in `prompt`. */
export function filterUnknownTerms(
  terms: ReadonlyArray<UnknownTerm>,
  prompt: string,
  knownWords: Iterable<string> = [],
): UnknownTerm[] {
  const known = new Set<string>();
  for (const w of knownWords) {
    const k = w.trim().toLowerCase();
    if (k) known.add(k);
  }
  const seen = new Set<string>();
  const out: UnknownTerm[] = [];
  for (const t of terms) {
    const word = typeof t?.word === "string" ? t.word.trim() : "";
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key) || known.has(key)) continue;
    if (!appearsOutsideCodeAndUrls(prompt, word)) continue;
    seen.add(key);
    const suggestion = typeof t.suggestion === "string" ? t.suggestion.trim() : "";
    out.push(suggestion ? { word, suggestion } : { word });
  }
  return out;
}
