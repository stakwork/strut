/**
 * Where the dream left off (`dream/turns`, `dream/changes`, `dream/done`):
 * per tree, the last turn of each conversation it has read, how far into each
 * type's changes in the graph it has read, and which records it read lately.
 * Each tree has its own marks, as each is tended by its own dream over what
 * may be the same conversations. Bookkeeping, so a file under the data
 * directory (`<dataDir>/dream/<tree>.json`) and never the graph: memory is
 * for what was said and what happened.
 *
 * A dream reads the NEWEST of what it has not read, so a tree says how things
 * stand today before it says how they stood two weeks ago (2026-12-24: a
 * first dream that began at the oldest turn wrote goals from the 10th, and
 * had two days of hourly dreams to go). Its marks move past all of it, and
 * what it could not take is kept here as LEFT (`left`, `behind`): the next
 * dream reads what is new first and then the newest of that.
 *
 * A dream run on a Concept BRANCH (plans/concept-evals.md item d) keeps
 * marks of its own, `<dataDir>/dream/branch-<name>/<tree>.json`, so trying a
 * dream on a branch never moves main's: its first read starts where main's
 * dream is then, and a branch made again under a dropped one's name starts
 * so too (the file names the branch it was written for, by when it was made).
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { REPLAY_REFUSED } from "../../../graph/cut.js";

export interface DreamState {
  /** Conversation id → the last turn number read. */
  marks: Record<string, number>;
  /** Where the next read starts: only the conversations written at or after
   *  this time can hold a turn past the marks (`conversations.changed`). A
   *  state from before it has none: that dream reads every conversation. */
  since?: string;
  /** Conversation id → its turns before its mark that no dream has read. */
  left?: Record<string, LeftTurns>;
  /** Node type → how far what changed of it was read (`dream/changes`). */
  changes?: Record<string, ChangePoint>;
  /** Node type → what changed of it before that point and no dream has read, the newest stretch first. */
  behind?: Record<string, Stretch[]>;
  /** Records it was handed lately, or found still changing, by ref_id. */
  seen?: Record<string, SeenRecord>;
  /** When it was last told how its tree was used (_use.ts). */
  use?: string;
  /** What this tree's dreams cost on the day one last finished (UTC). */
  spent?: { day: string; cost: number };
  /** When a dream last finished. */
  at?: string;
  /** A branch's file: the branch it was written for. */
  branch?: DreamBranch;
}

/** A place in a type's records, in the order they last changed: everything up
 *  to `at` was read, and of those that changed at that very moment (one write
 *  stamps all its records alike), the ones up to `ref`. */
export interface ChangePoint {
  at: string;
  ref?: string;
}

/** Turns of one conversation that no dream has read, though its mark is past
 *  them. */
export interface LeftTurns {
  /** None of them is newer than this: which conversation a dream looks in first. */
  before: string;
  /** Their numbers, as `[first, last]` runs, the oldest first. */
  turns: Array<[number, number]>;
}

/** Records of one type that no dream has read, in the order they last
 *  changed: those after `from`, down from `to`. `to` is a place as `from` is,
 *  read from the other end: everything that changed after `at` is dealt
 *  with, and of those that changed at that very moment, the ones up to
 *  `ref`; with no `ref`, none of them. */
export interface Stretch {
  from: ChangePoint;
  to: ChangePoint;
}

/** What the dream remembers of one record. */
export interface SeenRecord {
  /** When it was handed over, or first found still changing. */
  at: string;
  /** Handed over: its own stamp then, and what it said (`printsOf`), its
   *  words and links alone and with every count and time. */
  read?: { stamp: number; words: string; all: string };
}

/** What `dream/changes` read, as `dream/done` is given it: how far into each
 *  type, and the records it handed over or left still changing. */
export interface ChangesMark {
  points: Record<string, ChangePoint>;
  /** What is left of each type before its point: all of it, so a type
   *  with nothing left says so with an empty list. */
  left?: Record<string, Stretch[]>;
  seen: Record<string, SeenRecord>;
  /** The use of the tree was in it. */
  use?: string;
}

/** How long a record is remembered: past every wait `dream/changes` makes one take. */
const SEEN_MS = 7 * 86_400_000;

/** The Concept branch a dream runs on: its name, and when it was made. */
export interface DreamBranch {
  name: string;
  createdAt?: string;
}

/** A tree's file: its root's name, made safe for a file name; a branch's in a folder of its own. */
const fileOf = (dataDir: string, tree: string, branch?: string) =>
  join(dataDir, "dream", ...(branch ? [`branch-${branch}`] : []), `${tree.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_") || "tree"}.json`);

async function readAt(file: string): Promise<DreamState | null> {
  try {
    const s = JSON.parse(await readFile(file, "utf-8")) as Partial<DreamState>;
    return {
      marks: s.marks && typeof s.marks === "object" ? s.marks : {},
      ...(typeof s.since === "string" ? { since: s.since } : {}),
      ...(s.left && typeof s.left === "object" ? { left: s.left } : {}),
      ...(s.changes && typeof s.changes === "object" ? { changes: s.changes } : {}),
      ...(s.behind && typeof s.behind === "object" ? { behind: s.behind } : {}),
      ...(s.seen && typeof s.seen === "object" ? { seen: s.seen } : {}),
      ...(typeof s.use === "string" ? { use: s.use } : {}),
      ...(s.spent && typeof s.spent.day === "string" && typeof s.spent.cost === "number" ? { spent: s.spent } : {}),
      ...(typeof s.at === "string" ? { at: s.at } : {}),
      ...(s.branch && typeof s.branch.name === "string" ? { branch: s.branch } : {}),
    };
  } catch {
    return null;
  }
}

/** Is `a` further on than `b`? */
const isPast = (a: ChangePoint, b: ChangePoint) => Date.parse(a.at) > Date.parse(b.at) || (Date.parse(a.at) === Date.parse(b.at) && (a.ref ?? "") > (b.ref ?? ""));

/** The state, or null when no dream has finished here yet. On a branch,
 *  its own once its dream finished there, else main's: where it starts. */
export async function readState(dataDir: string, tree: string, branch?: DreamBranch): Promise<DreamState | null> {
  if (branch) {
    const own = await readAt(fileOf(dataDir, tree, branch.name));
    if (own && own.branch?.createdAt === branch.createdAt) return own;
  }
  const main = await readAt(fileOf(dataDir, tree));
  if (!main || !branch) return main;
  const { branch: _, ...start } = main;
  return start;
}

/** What one dream read, as `dream/done` is given it. */
export interface DreamRead {
  /** Conversation id → the last turn read (dream/turns' `cursor`). */
  cursor: Record<string, number>;
  /** Where the next read starts (dream/turns' `since`). Left out: where it was. */
  since?: string;
  /** The turns it left unread before those marks (dream/turns' `left`): all
   *  of them. Left out: what was left before. */
  left?: Record<string, LeftTurns>;
  /** How far the graph was read (dream/changes' `mark`). Left out: where it was. */
  changes?: ChangesMark;
  /** What this dream's model calls cost. */
  cost?: number;
}

/** Move each mark forward to `cursor`'s, never back, and the next read's
 *  start to `since`, and the graph's to `changes`; what was left unread is
 *  as this dream found it, and what it cost is added to its day's. Main's,
 *  or the branch's own. */
export async function advanceState(dataDir: string, tree: string, read: DreamRead, now: Date, branch?: DreamBranch): Promise<DreamState> {
  const { cursor, since, changes } = read;
  const prev = await readState(dataDir, tree, branch);
  const marks = { ...(prev?.marks ?? {}) };
  for (const [id, turn] of Object.entries(cursor)) if (Number.isInteger(turn) && turn > (marks[id] ?? -1)) marks[id] = turn;
  const start = since ?? prev?.since;
  const left = read.left ?? prev?.left ?? {};
  const points = { ...(prev?.changes ?? {}) };
  for (const [type, p] of Object.entries(changes?.points ?? {})) if (!points[type] || isPast(p, points[type]!)) points[type] = p;
  const behind = Object.fromEntries(Object.entries({ ...prev?.behind, ...changes?.left }).filter(([, stretches]) => stretches.length));
  const seen = Object.fromEntries(Object.entries({ ...prev?.seen, ...changes?.seen }).filter(([, r]) => Date.parse(r.at) > now.getTime() - SEEN_MS));
  const use = [prev?.use, changes?.use].filter((x) => x !== undefined).sort().at(-1);
  const day = now.toISOString().slice(0, 10);
  const cost = (prev?.spent?.day === day ? prev.spent.cost : 0) + (Number.isFinite(read.cost) ? Math.max(0, read.cost!) : 0);
  const state: DreamState = {
    marks,
    ...(start ? { since: start } : {}),
    ...(Object.keys(left).length ? { left } : {}),
    ...(Object.keys(points).length ? { changes: points } : {}),
    ...(Object.keys(behind).length ? { behind } : {}),
    ...(Object.keys(seen).length ? { seen } : {}),
    ...(use ? { use } : {}),
    spent: { day, cost },
    at: now.toISOString(),
    ...(branch ? { branch } : {}),
  };
  const file = fileOf(dataDir, tree, branch?.name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(state, null, 2), "utf-8");
  return state;
}

/** The branch a dream's step runs on (`ctx.branch`), with when it was made
 *  (`ctx.services.branches`); undefined on main. */
export async function branchOfDream(ctx: { branch?: string; services?: unknown } | undefined): Promise<DreamBranch | undefined> {
  const name = ctx?.branch;
  if (!name) return undefined;
  const branches = (ctx?.services as { branches?: { get(name: string): Promise<{ createdAt: string } | null> } } | undefined)?.branches;
  const made = await branches?.get(name).catch(() => null);
  return { name, ...(made?.createdAt ? { createdAt: made.createdAt } : {}) };
}

/** No step of the dream runs in a run that replays a past job: it reads what
 *  everyone's work left, and its marks are a file, which the cut that holds
 *  the graph's writes (src/graph/cut.ts) knows nothing of. */
export function notInReplay(ctx: { trial?: { cut?: string } } | undefined, step: string): void {
  if (ctx?.trial?.cut) throw new Error(`${step}: ${REPLAY_REFUSED}`);
}

export function dataDirOf(ctx: { services?: unknown; trial?: { cut?: string } } | undefined, step: string): string {
  notInReplay(ctx, step);
  const dir = (ctx?.services as { dataDir?: string } | undefined)?.dataDir;
  if (!dir) throw new Error(`${step} needs a strut server with a data directory (ctx.services.dataDir)`);
  return dir;
}
