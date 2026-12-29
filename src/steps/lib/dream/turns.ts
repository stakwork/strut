import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { CONVERSATION_TURNS_MAX, type ConversationTurn, type ConversationsCapability } from "../../../conversations.js";
import type { KnowledgeCapability } from "../../../knowledge.js";
import { branchOfDream, dataDirOf, readState, type LeftTurns } from "./_state.js";

/** A turn still in flight: the dream waits for it, and for the turns after it. */
const LIVE = new Set(["running", "paused", "stale"]);
/** A record stamped just before a read may reach its day log just after it:
 *  the next dream reads from this much earlier than this one began. */
const WRITE_SLACK_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)} […${s.length - max} more chars]` : s);

/** Runs in order, with those that touch made one. */
function joined(runs: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const [a, b] of [...runs].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Turn numbers as `[first, last]` runs, the oldest first. */
export const runsOf = (turns: readonly number[]): Array<[number, number]> => joined(turns.map((n) => [n, n]));

/** A run, named as `knowledge/add-evidence` takes it, with the Concept pages
 *  it opened: null when its log does not say. */
export interface DreamRun {
  workflow: string;
  run: string;
  opened: string[] | null;
}

export interface DreamTurn extends DreamRun {
  session: string;
  turn: number;
  at: string;
  status: string;
  /** The person's words. Absent on a WAKE: strut's own turn after a job
   *  ended, kept so the reply a person then corrects is in the transcript. */
  said?: string;
  /** What the assistant answered. */
  reply: string;
  /** Who said it, when the turn names them. */
  said_by?: string;
  /** A wake: the job run(s) it reports on. */
  jobs?: Array<{ job: string } & Partial<DreamRun>>;
}

const openedLine = (label: string, opened: string[] | null | undefined) =>
  `${label}: ${opened === null || opened === undefined ? "not known" : opened.length ? opened.join(", ") : "no Concept"}`;

/** The turns as a transcript: each header names the run a remark can be
 *  recorded against. */
export function renderTurns(turns: readonly DreamTurn[]): string {
  return turns
    .map((t) =>
      [
        `[session ${t.session} · turn ${t.turn} · ${t.at} · ${t.status} · run ${t.workflow} ${t.run}${t.said === undefined ? " · after a job ended" : ""}${t.said_by ? ` · said by ${t.said_by}` : ""}]`,
        openedLine("OPENED", t.opened),
        ...(t.jobs ?? []).map((j) => openedLine(`JOB ${j.job}${j.run ? ` (run ${j.workflow ?? "?"} ${j.run})` : ""} OPENED`, j.opened)),
        ...(t.said === undefined ? [] : [`PERSON: ${t.said}`]),
        `ASSISTANT: ${t.reply || "(no reply)"}`,
      ].join("\n"),
    )
    .join("\n\n");
}

/**
 * The newest turns of the conversations with the assistant that no dream has
 * read, in the order they were said. Deterministic: the model is handed the
 * transcript, it does not go looking for it.
 *
 * NEWEST first, so a dream that has more to read than it can take (its
 * first, one after a day it did not run) learns how things stand now before
 * how they stood. Every mark moves past all of it, and what was not taken is
 * `left`: the next dream reads what is new, and then the newest of that. A
 * turn older than `days` is never read, so what is left runs out.
 */
export default defineStep({
  type: "dream/turns",
  effect: "read",
  // It reads EVERY person's conversations: the dream's alone, never a
  // step the meta surface runs or an app's page calls (src/sealed.ts).
  sealed: true,
  description:
    "The newest turns of the conversations with the assistant that no dream has read yet, in the order they were said: { count, turns: [{ session, turn, at, status, workflow, run, opened, said, reply, said_by?, jobs? }], cursor, since, left, more, text }. " +
    "`workflow` + `run` name the turn's own run and `opened` the Concepts it opened (null: its log does not say). A turn with no `said` is a WAKE, the assistant reporting on a job that ended: " +
    "it is kept so that what a person then corrects is in the transcript, with `jobs`, the job run(s) it reports on and the Concepts each opened. " +
    "`text` is the same turns as a transcript. `cursor`, `since` and `left` are what dream/done takes once they are dealt with. Over the limit the NEWEST are handed over: `left` is the older ones, which the next runs read, newest first, after what is new then, and `more` says there are some. " +
    "A turn the person stopped has status `cancelled`. No turn older than `days` is read. It refuses when the tree's root Concept does not exist.",
  input: z.object({
    tree: z.string().optional().default("Personal").describe("The tree this dream tends (its root Concept's name): each tree keeps its own marks."),
    limit: z.number().int().positive().max(200).optional().default(60).describe("Most turns to return (default 60)."),
    chars: z.number().int().positive().optional().default(60_000).describe("Most text of all the turns together (default 60000)."),
    days: z.number().int().positive().max(365).optional().default(14).describe("How far back a dream reads (default 14 days): an older turn that no dream has read is never read."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const dir = dataDirOf(ctx, "dream/turns");
    const services = ctx?.services as { conversations?: ConversationsCapability; knowledge?: KnowledgeCapability } | undefined;
    const conversations = services?.conversations;
    if (!conversations) throw new Error("dream/turns needs the conversation index (ctx.services.conversations). The standard strut server provides it.");
    const knowledge = services?.knowledge;
    if (!knowledge) throw new Error("dream/turns needs the claims layer (ctx.services.knowledge): a strut server on a graph, with claims on");
    // A dream with no tree to tend stops here: nothing read, nothing sent to a model, nothing marked.
    if (!(await knowledge.page(cfg.tree))) throw new Error(`dream/turns: there is no Concept "${cfg.tree}" to tend: the dream's \`root\` names the tree's root Concept`);

    // A dream on a Concept branch reads by marks of its own (_state.ts).
    const state = await readState(dir, cfg.tree, await branchOfDream(ctx));
    // Before anything is read: a conversation written from now on is the next dream's.
    const now = new Date(Date.now() - WRITE_SLACK_MS).toISOString();
    const floor = Date.now() - cfg.days * DAY_MS;
    // The dream is strut's own job over the conversations: it reads them all, as the run logs can be.
    const viewer = { all: true } as const;
    const said = (t: ConversationTurn) => (!!t.wake || !!t.prompt?.trim()) && Date.parse(t.at) >= floor;
    const pool: Array<{ c: string; t: ConversationTurn }> = [];
    const seen: Record<string, number> = {};

    // What is NEW: only the conversations written since the last dream's `since` (the first
    // dream's window, a state from before `since` every one, once) can hold a turn past its mark.
    for (const c of await conversations.changed(state ? state.since : new Date(floor).toISOString())) {
      const mark = state?.marks[c.id] ?? -1;
      if (c.turns - 1 <= mark || Date.parse(c.updatedAt) < floor) continue;
      const fresh: ConversationTurn[] = [];
      let before: number | undefined;
      for (;;) {
        const view = await conversations.get({ session: c.id, limit: CONVERSATION_TURNS_MAX, ...(before !== undefined ? { before } : {}) }, viewer);
        if (!view) break;
        fresh.push(...view.turns.filter((t) => t.turn > mark));
        if (view.next === undefined || view.turns.every((t) => t.turn <= mark) || view.turns.some((t) => Date.parse(t.at) < floor)) break;
        before = view.next;
      }
      fresh.sort((a, b) => a.turn - b.turn);
      for (const t of fresh) {
        if (LIVE.has(t.status)) break;
        // Read, whether or not it is kept: the mark moves past a turn too old to read.
        seen[c.id] = t.turn;
        if (said(t)) pool.push({ c: c.id, t });
      }
    }

    // What earlier dreams LEFT, the conversation that holds the newest of it first, and only as
    // far as this dream can take: once it has its fill of turns newer than all a conversation
    // holds, that one and the rest are not opened.
    const fill = () => (pool.length < cfg.limit ? "" : pool.map((p) => p.t.at).sort().at(-cfg.limit)!);
    /** Conversation id → what is left of it that was not opened here, and what none of that is newer than. */
    const below: Record<string, LeftTurns> = {};
    const behind = Object.entries(state?.left ?? {}).filter(([, l]) => Date.parse(l.before) >= floor && l.turns.length);
    for (const [id, l] of behind.sort((a, b) => b[1].before.localeCompare(a[1].before))) {
      if (fill() > l.before) {
        below[id] = l;
        continue;
      }
      const top = l.turns.at(-1)![1];
      const view = await conversations.get({ session: id, limit: CONVERSATION_TURNS_MAX, before: top + 1 }, viewer);
      if (!view?.turns.length) continue; // the conversation is gone
      const lowest = Math.min(...view.turns.map((t) => t.turn));
      const mine = view.turns.filter((t) => l.turns.some(([a, b]) => t.turn >= a && t.turn <= b));
      for (const t of mine) if (said(t)) pool.push({ c: id, t });
      // What this page did not reach, unless it reached a turn too old to read: then so is the rest.
      const rest = l.turns.flatMap(([a, b]): Array<[number, number]> => (a < lowest ? [[a, Math.min(b, lowest - 1)]] : []));
      const oldest = view.turns.reduce((m, t) => (t.at < m ? t.at : m), view.turns[0]!.at);
      if (rest.length && Date.parse(oldest) >= floor) below[id] = { before: oldest, turns: rest };
    }

    // The newest of all of it, as many as fit.
    pool.sort((a, b) => b.t.at.localeCompare(a.t.at) || b.t.turn - a.t.turn);
    // Which pages each run opened, off its log: what tells "never opened" from "opened and not followed".
    const opened = (workflow: string, run: string) => knowledge.opened(workflow, run).catch(() => null);
    const turns: DreamTurn[] = [];
    let room = cfg.chars;
    for (const { c, t } of pool.slice(0, cfg.limit)) {
      // The job runs it woke on; a decision it woke on is the card's, in the thread.
      const wake = t.wake && typeof t.wake === "object" ? [t.wake, ...(t.wake.also ?? [])].flatMap((w) => (w.job && !w.proposal ? [{ job: w.job, runId: w.runId }] : [])) : [];
      const jobs: NonNullable<DreamTurn["jobs"]> = [];
      for (const j of wake) {
        // The job run's workflow is on what it delivered; without it the run cannot be named.
        const workflow = t.delivered?.find((d) => d.runId === j.runId)?.workflow;
        jobs.push({ job: j.job, ...(workflow ? { workflow, run: j.runId, opened: await opened(workflow, j.runId) } : {}) });
      }
      const turn: DreamTurn = {
        session: c,
        turn: t.turn,
        at: t.at,
        status: t.status,
        workflow: t.workflow,
        run: t.runId,
        opened: await opened(t.workflow, t.runId),
        ...(t.wake ? {} : { said: cut(t.prompt!.trim(), 2000) }),
        reply: cut((t.text ?? t.ask ?? t.error ?? "").trim(), 1500),
        ...(t.by ? { said_by: t.by } : {}),
        ...(jobs.length ? { jobs } : {}),
      };
      room -= renderTurns([turn]).length + 2;
      if (room < 0 && turns.length) break; // the rest wait, and one too long for all of it goes alone
      turns.push(turn);
    }
    // What was not taken is left, with what was not opened: every mark is past it.
    const rest = new Map<string, { before: string; turns: number[] }>();
    for (const { c, t } of pool.slice(turns.length)) {
      const r = rest.get(c) ?? { before: t.at, turns: [] };
      if (t.at > r.before) r.before = t.at;
      r.turns.push(t.turn);
      rest.set(c, r);
    }
    const left: Record<string, LeftTurns> = {};
    for (const id of new Set([...Object.keys(below), ...rest.keys()])) {
      const [under, taken] = [below[id], rest.get(id)];
      left[id] = { before: [under?.before, taken?.before].filter((x) => x !== undefined).sort().at(-1)!, turns: joined([...(under?.turns ?? []), ...runsOf(taken?.turns ?? [])]) };
    }
    const more = Object.keys(left).length > 0;
    turns.reverse();
    return { count: turns.length, turns, cursor: seen, since: now, left, ...(more ? { more: true } : {}), text: renderTurns(turns) };
  },
});
