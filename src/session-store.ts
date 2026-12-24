/**
 * Agent sessions (plans/agent-sessions.md) — the threads an `agent` step
 * with `session` set continues. One append-only thread per id, the chat
 * store's shape:
 *
 *   sessions/<encodeURIComponent(id)>/
 *     system.md       — the system prompt, written by turn 0, never rewritten
 *     messages.jsonl  — append-only ModelMessages, as sent and generated
 *     turns.jsonl     — one line per SUCCESSFUL turn: the commit record
 *
 * A turn line is the commit: message lines past the last committed turn (a
 * crash between the two appends) are ignored on load and dropped before the
 * next append. They were never replayed to a model.
 *
 * The run log holds each TURN (`step.end.messages`); this store holds the
 * thread. There is no meta file: a session's summary is its first and last
 * turn lines.
 */

import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StoredMessage } from "./chat-store.js";
import { newestWritten } from "./store.js";
import type { RunAttachment } from "./core.js";

// ── ids ────────────────────────────────────────────────────────────────────

/** Longest id. With every other character a slash the encoded directory
 *  name is still under a filesystem's 255. */
export const SESSION_ID_MAX = 120;

const SEGMENT_RE = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/** Why `id` is not a usable session (or workdir) name — `null` when it is.
 *  `/`-separated segments, each starting and ending with a letter or digit.
 *  Strict on purpose: a multi-segment template renders a missing value as
 *  "", so `"{{ input.session }}/review"` without a session is `/review` —
 *  which, accepted, would be one thread shared by every run that forgot to
 *  pass an id. */
export function idProblem(id: unknown): string | null {
  if (typeof id !== "string" || !id) return "is empty";
  if (id.length > SESSION_ID_MAX) return `is longer than ${SESSION_ID_MAX} characters`;
  for (const seg of id.split("/")) {
    if (!seg) return "has an empty segment — is a template value missing?";
    if (!SEGMENT_RE.test(seg)) {
      return `has an invalid segment "${seg}" (letters, digits, ". _ -" inside; a letter or digit at each end) — is a template value missing?`;
    }
  }
  return null;
}

/** Where a PEER's ids live (plans/federation.md §3): the `job` a peer
 *  launches under and every session its run opens are kept under this
 *  prefix, so a name a peer chooses never opens a local job's directory,
 *  files and holds, or a local thread (the job agent's is its job id). */
export const PEER_NAMESPACE = "peer/";

/** `id` in the peer namespace — left as it is when it already is there: a
 *  peer run's `$job` arrives namespaced (`peer/<job>`), so a thread named
 *  after the job — the builder's and the job agent's — is `peer/<job>`,
 *  never `peer/peer/<job>`. */
export function peerScoped(id: string): string {
  return id.startsWith(PEER_NAMESPACE) ? id : `${PEER_NAMESPACE}${id}`;
}

/** Where a peer run's session `id` opens: under `PEER_NAMESPACE`, unless
 *  the run was launched by a PERSON's credential (`person`: its actor,
 *  scope `peer:person`) and the id is that person's own — `<person>` or
 *  `<person>/…` — which opens as it is: the person's thread with this
 *  strut, the one their host's launches use too
 *  (plans/chained-orchestrators.md §2). So does the conversation the run
 *  CONTINUES (`continues`, `RunEvent.continues`): one the person took a
 *  turn in, or a shared one, that the launcher checked against the
 *  conversation index (plans/jamie-app.md §2.2). */
export function peerSessionId(id: string, person?: string, continues?: string): string {
  if (person && (id === person || id.startsWith(`${person}/`))) return id;
  if (person && continues && id === continues) return id;
  return peerScoped(id);
}

/** Where a PUBLIC run's sessions live (plans/paid-runs.md §6): a run
 *  anyone launched opens every session under `public/<runId>/` — a priced
 *  one under `public/<token id>/` — so a name a stranger chooses never
 *  opens a local thread or another caller's. */
export const PUBLIC_NAMESPACE = "public/";

/** Where a public run's session `id` opens: `public/<scope>/<id>`, left as
 *  it is when it already is there. `scope` is the run's id (a free run);
 *  a paid run's is its credit token's (plans/paid-runs.md §6, item 5). */
export function publicSessionId(id: string, scope: string): string {
  const prefix = `${PUBLIC_NAMESPACE}${scope}/`;
  return id.startsWith(prefix) ? id : `${prefix}${id}`;
}

/** Where a HOST's conversations live (plans/jamie-in-tribes.md §5.1):
 *  `host/<name>/…`, opened by the host, not by a person — a tribe's thread
 *  has several speakers. A conversation (src/conversations.ts), listed for
 *  each person who took a turn in it, continued by its host alone. */
export const HOST_NAMESPACE = "host/";

/** The host a session id is under (`host/<name>/…`), or undefined. */
export function hostOfSession(id: string): string | undefined {
  return /^host\/([^/]+)\/./.exec(id)?.[1];
}

/** Where a host run's session `id` opens: under `host/<host>/`, left as it
 *  is when it already is there — a host's run opens no other thread. */
export function hostSessionId(id: string, host: string): string {
  const prefix = `${HOST_NAMESPACE}${host}/`;
  return id.startsWith(prefix) ? id : `${prefix}${id}`;
}

/** Where an APP's ids live (plans/apps.md §12): a job id a page names is
 *  kept under `app/<name>/`, as a peer's is kept under `peer/`. */
export const APP_NAMESPACE = "app/";

/** `id` in app `app`'s namespace — left as it is when it already is there. */
export function appScoped(app: string, id: string): string {
  const prefix = `${APP_NAMESPACE}${app}/`;
  return id.startsWith(prefix) ? id : `${prefix}${id}`;
}

/** An actor as one id segment: as it is when it is one (and short), else a
 *  digest of it. */
export function actorSegment(actor: string): string {
  return actor.length <= 40 && SEGMENT_RE.test(actor) ? actor : `u${createHash("sha256").update(actor).digest("hex").slice(0, 16)}`;
}

/** Prefix for sessions opened by a non-first-party app (`app/<name>/<viewer>/`). */
export function appSessionPrefix(app: string, actor?: string): string {
  return `${APP_NAMESPACE}${app}/${actor ? `${actorSegment(actor)}/` : ""}`;
}

/** The app `viewer`'s chat `id` is in (`app/<name>/<viewer>/…`), or undefined. */
export function appOfSession(id: string, viewer: string): string | undefined {
  const end = id.startsWith(APP_NAMESPACE) ? id.indexOf(`/${actorSegment(viewer)}/`, APP_NAMESPACE.length) : -1;
  return end > 0 ? id.slice(APP_NAMESPACE.length, end) : undefined;
}

/** Where a session `id` opens in a run an APP launched (`ctx.app`): under
 *  `app/<name>/<viewer>/`, so a page — code a model wrote — never opens a
 *  thread that is not its viewer's in this app: the person's own
 *  conversation with the assistant elsewhere, or another viewer's here.
 *  The run's own JOB (already `app/<name>/<job>`, the app's library: every
 *  viewer's) opens as it is, as the job agent's thread is its job id. A
 *  FIRST-PARTY app's run (`firstParty`, plans/jamie-app.md §3) opens its
 *  viewer's own sessions — `<actor>`, `<actor>/…` — as they are, as a
 *  person token does (`peerSessionId`): the person's conversations; and
 *  the conversation the run CONTINUES (`continues`), as a person token's. */
export function appSessionId(id: string, app: string, actor?: string, job?: string, firstParty?: boolean, continues?: string): string {
  if (job && id === job) return id;
  if (firstParty && actor && (id === actor || id.startsWith(`${actor}/`))) return id;
  if (firstParty && actor && continues && id === continues) return id;
  const prefix = appSessionPrefix(app, actor);
  return id.startsWith(prefix) ? id : `${prefix}${id}`;
}

/** The one directory (or file stem) an id is stored under: flat, so
 *  `abc/review` is a sibling of `abc`, never its child. */
export function encodeId(id: string): string {
  return encodeURIComponent(id);
}

// ── records ────────────────────────────────────────────────────────────────

/** A turn's reply and question in its output (a job's, the assistant's): `output.object ?? output`,
 *  `text`, `ask` as a string or `{ message }`, and `ask.secret` (a secret NAME). */
export function replyOf(output: unknown): { text?: string; ask?: string; secret?: string } {
  const o = output && typeof output === "object" ? (output as Record<string, unknown>) : undefined;
  const obj = o?.["object"] && typeof o["object"] === "object" ? (o["object"] as Record<string, unknown>) : o;
  const text = typeof obj?.["text"] === "string" ? obj["text"] : typeof output === "string" ? output : undefined;
  const a = obj?.["ask"];
  const ask = typeof a === "string" ? a : a && typeof a === "object" ? (a as Record<string, unknown>)["message"] : undefined;
  // `ask.secret`: the NAME of a secret the person is asked to type into a
  // box under the question (never a value; the model never sees one).
  const named = a && typeof a === "object" ? (a as Record<string, unknown>)["secret"] : undefined;
  const secret = typeof named === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(named.trim()) ? named.trim() : undefined;
  return {
    ...(text?.trim() ? { text: text.trim() } : {}),
    ...(typeof ask === "string" && ask.trim() ? { ask: ask.trim() } : {}),
    ...(secret ? { secret } : {}),
  };
}

/** A long text as its start and its end: what was pasted sits between. */
export function gist(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const tail = Math.floor(max / 3);
  return `${t.slice(0, max - tail)} … ${t.slice(-tail)}`;
}

/** What a turn was asked and what it answered, each cut to its gist. */
export interface Exchange {
  said?: string;
  answered?: string;
}
const EXCHANGE_MAX = 600;

/** A turn's `exchange`: `said` the message it answers, `output` its answer.
 *  Undefined with neither. */
export function exchangeOf(said: string | undefined, output: unknown): Exchange | undefined {
  const { text, ask } = replyOf(output);
  const answered = [text, ask].filter(Boolean).join("\n");
  const out = { ...(said?.trim() ? { said: gist(said, EXCHANGE_MAX) } : {}), ...(answered ? { answered: gist(answered, EXCHANGE_MAX) } : {}) };
  return Object.keys(out).length ? out : undefined;
}

/** What the step knows about a turn; the store adds where it sits. */
export interface NewTurn {
  /** The run-store key of the run that made the turn. */
  workflow: string;
  runId: string;
  /** The step's event path in that run. */
  path: string;
  actor?: string;
  principal?: string;
  /** The job the run was launched under (plans/jobs.md §1): which job the
   *  turn was made under, so a thread is found from its job whatever its
   *  id (plans/job-index.md §4). Records, ties nothing. */
  job?: string;
  /** The Concept branch the run was on (src/branches.ts): a conversation
   *  stays on its first turn's (`bindBranch`). Absent: main. */
  branch?: string;
  /** The files this turn's prompt carried (`ctx.attachments`), saved under
   *  `runId`'s artifacts: what a later turn's tools may hand on (job/start).
   *  Absent when it carried none. */
  attachments?: RunAttachment[];
  /** A WAKE turn (src/wake.ts): strut ran it because a job ended, not
   *  because a person wrote — what the wake's loop cap counts, and how a
   *  host tells it from a person's message. Absent on a person's turn. */
  wake?: true;
  /** What the workflow asked to keep on the line (the agent step's `tags`),
   *  read back by a later run of it, never by the step: the hashes of the
   *  Recent Work section and of the server's memory the turn's prompt
   *  carried (`context/recent`, `context/memory`).
   *  Absent when none were given. */
  tags?: Record<string, string>;
  /** On a turn that compacted: the tags of what its compaction carried over
   *  (the agent step's `carry`), so a step that leaves out what the thread
   *  has seen knows the copy after the boundary. Absent when it carried
   *  nothing, and on every other turn. */
  carried?: Record<string, string>;
  /** The turn in a few words, off its line alone: what a step that reads the
   *  next message takes it to answer (`context/memory`: "yes, do it"). */
  exchange?: Exchange;
  provider: string;
  /** Canonical `provider/id`. */
  model: string;
  /** The turn went through an LLM gateway (`ResolvedModel.routed`). */
  routed: boolean;
  usage?: unknown;
  cost?: number;
  /** The context after the turn's last model call. */
  context?: { used: number; limit: number };
  /** When the turn's last model call started (ISO): what prompt-cache
   *  expiration is measured from. Absent on scripted turns (`reply`), ACP
   *  turns, and turns recorded before this field. */
  cacheAt?: string;
  /** Scripted turn (`reply`, e.g. `conversation/start`): made 0 model calls
   *  and wrote no prompt cache. */
  scripted?: true;
  /** Where the NEXT turn's replay begins: an absolute index into
   *  `messages.jsonl`, set by a turn that compacted the thread
   *  (plans/compaction.md) to the index of its `[compaction]` message.
   *  Absent → inherited from the previous line (0 at first); every stored
   *  line states it. Offsets stay absolute: the whole thread is still there. */
  replayFrom?: number;
}

export interface SessionTurn extends NewTurn {
  /** 0-based. */
  turn: number;
  at: string;
  /** Messages in the thread before this turn… */
  offset: number;
  /** …and how many this turn appended. */
  count: number;
}

export interface Session {
  id: string;
  system: string;
  messages: StoredMessage[];
  turns: SessionTurn[];
  /** The last turn's `replayFrom`: where the next turn starts replaying. */
  replayFrom: number;
}

export interface SessionInfo {
  id: string;
  turns: number;
  messages: number;
  createdAt: string;
  updatedAt: string;
  /** The principal (else the actor) of turn 0. Recorded, never checked. */
  createdBy?: string;
  /** The distinct jobs its turns were made under, in order of first
   *  appearance. Absent when no turn carried one. */
  jobs?: string[];
  provider: string;
  model: string;
  context?: { used: number; limit: number };
}

export function sessionInfo(id: string, turns: SessionTurn[]): SessionInfo | null {
  const first = turns[0];
  const last = turns[turns.length - 1];
  if (!first || !last) return null;
  const createdBy = first.principal ?? first.actor;
  const jobs = [...new Set(turns.map((t) => t.job).filter((j): j is string => typeof j === "string" && j.length > 0))];
  return {
    id,
    turns: turns.length,
    messages: last.offset + last.count,
    createdAt: first.at,
    updatedAt: last.at,
    ...(createdBy ? { createdBy } : {}),
    ...(jobs.length ? { jobs } : {}),
    provider: first.provider,
    model: last.model,
    ...(last.context ? { context: last.context } : {}),
  };
}

// ── interface ──────────────────────────────────────────────────────────────

/** `GET /sessions`: the newest this many sessions when no `limit` is asked,
 *  and at most `SESSION_LIST_MAX_LIMIT` — each is a read of its turn lines. */
export const SESSION_LIST_DEFAULT_LIMIT = 100;
export const SESSION_LIST_MAX_LIMIT = 500;

export interface SessionStore {
  /** The thread, or `null` when no turn was ever committed under `id`. */
  load(id: string): Promise<Session | null>;
  /** The turn lines alone, oldest first (`[]` for none): what reads a
   *  thread's history without its messages (src/conversations.ts). */
  turns(id: string): Promise<SessionTurn[]>;
  /** Commit one turn. `system` is stored by turn 0 and ignored after. */
  appendTurn(id: string, turn: { system: string; messages: unknown[]; record: NewTurn }): Promise<SessionTurn>;
  /** Newest first; with `limit`, the newest that many, reading no other
   *  session's turn lines. */
  list(opts?: { limit?: number }): Promise<SessionInfo[]>;
  delete(id: string): Promise<void>;
}

function checked(id: string): string {
  const problem = idProblem(id);
  if (problem) throw new Error(`Invalid session id "${id}": ${problem}`);
  return id;
}

const newestFirst = (a: SessionInfo, b: SessionInfo) => b.updatedAt.localeCompare(a.updatedAt);

function nextTurn(turns: SessionTurn[], count: number, record: NewTurn): SessionTurn {
  const last = turns[turns.length - 1];
  return {
    turn: turns.length,
    at: new Date().toISOString(),
    offset: last ? last.offset + last.count : 0,
    count,
    ...record,
    // Carried forward, so every line says where the replay begins.
    replayFrom: record.replayFrom ?? last?.replayFrom ?? 0,
  };
}

/** Where a thread's next turn starts replaying: its last line's word. */
export function replayFromOf(turns: SessionTurn[]): number {
  return turns[turns.length - 1]?.replayFrom ?? 0;
}

// ── filesystem ─────────────────────────────────────────────────────────────

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

async function readLines(file: string): Promise<string[]> {
  try {
    return (await readFile(file, "utf-8")).split("\n").filter((l) => l.trim());
  } catch {
    return [];
  }
}

export class FileSessionStore implements SessionStore {
  constructor(private root: string) {}

  private dir(id: string): string {
    return join(this.root, "sessions", encodeId(checked(id)));
  }

  async turns(id: string): Promise<SessionTurn[]> {
    return (await readLines(join(this.dir(id), "turns.jsonl"))).map((l) => JSON.parse(l) as SessionTurn);
  }

  async load(id: string): Promise<Session | null> {
    const turns = await this.turns(id);
    const last = turns[turns.length - 1];
    if (!last) return null;
    const dir = this.dir(id);
    const lines = await readLines(join(dir, "messages.jsonl"));
    return {
      id,
      system: await readFile(join(dir, "system.md"), "utf-8"),
      messages: lines.slice(0, last.offset + last.count).map((l) => JSON.parse(l) as StoredMessage),
      turns,
      replayFrom: replayFromOf(turns),
    };
  }

  async appendTurn(id: string, turn: { system: string; messages: unknown[]; record: NewTurn }): Promise<SessionTurn> {
    const dir = this.dir(id);
    const turns = await this.turns(id);
    const line = nextTurn(turns, turn.messages.length, turn.record);
    await mkdir(dir, { recursive: true });
    if (!turns.length) await writeFile(join(dir, "system.md"), turn.system, "utf-8");
    // Lines a crash left behind an uncommitted turn go first.
    const file = join(dir, "messages.jsonl");
    const lines = await readLines(file);
    if (lines.length > line.offset) await writeFile(file, lines.slice(0, line.offset).join("\n") + "\n", "utf-8");
    if (turn.messages.length) await appendFile(file, jsonl(turn.messages), "utf-8");
    await appendFile(join(dir, "turns.jsonl"), jsonl([line]), "utf-8");
    return line;
  }

  async list(opts: { limit?: number } = {}): Promise<SessionInfo[]> {
    let names: string[];
    try {
      names = await readdir(join(this.root, "sessions"));
    } catch {
      return [];
    }
    const out: SessionInfo[] = [];
    // A page reads its own turn lines alone: the newest written first.
    const limit = opts.limit;
    for (const name of limit === undefined ? names : await newestWritten(names, (n) => join(this.root, "sessions", n, "turns.jsonl"))) {
      if (limit !== undefined && out.length >= limit) break;
      let id: string;
      try {
        id = decodeURIComponent(name);
      } catch {
        continue;
      }
      if (idProblem(id)) continue;
      const info = sessionInfo(id, await this.turns(id));
      if (info) out.push(info);
    }
    return out.sort(newestFirst);
  }

  async delete(id: string): Promise<void> {
    await rm(this.dir(id), { recursive: true, force: true });
  }
}

// ── in-memory ──────────────────────────────────────────────────────────────

export class MemorySessionStore implements SessionStore {
  sessions = new Map<string, Session>();

  async load(id: string): Promise<Session | null> {
    const s = this.sessions.get(checked(id));
    // Copies: the caller may hold them across a later append.
    return s ? { ...s, messages: [...s.messages], turns: [...s.turns], replayFrom: replayFromOf(s.turns) } : null;
  }

  async turns(id: string): Promise<SessionTurn[]> {
    return [...(this.sessions.get(checked(id))?.turns ?? [])];
  }

  async appendTurn(id: string, turn: { system: string; messages: unknown[]; record: NewTurn }): Promise<SessionTurn> {
    const s = this.sessions.get(checked(id)) ?? { id, system: turn.system, messages: [], turns: [], replayFrom: 0 };
    const line = nextTurn(s.turns, turn.messages.length, turn.record);
    // Through JSON, like the file store: what is read back is what a file
    // would hold.
    s.messages.push(...(JSON.parse(JSON.stringify(turn.messages)) as StoredMessage[]));
    s.turns.push(line);
    this.sessions.set(id, s);
    return line;
  }

  async list(opts: { limit?: number } = {}): Promise<SessionInfo[]> {
    const out: SessionInfo[] = [];
    for (const s of this.sessions.values()) {
      const info = sessionInfo(s.id, s.turns);
      if (info) out.push(info);
    }
    return out.sort(newestFirst).slice(0, opts.limit);
  }

  async delete(id: string): Promise<void> {
    this.sessions.delete(checked(id));
  }
}

/** The files a thread's turns carried (`SessionTurn.attachments`), newest
 *  turn first, each with the run whose artifacts hold it: what an agent on
 *  the thread hands its tools after its own run's (`ctx.attachments`), so
 *  job/start can hand on a file from an earlier message. */
export function threadAttachments(turns: SessionTurn[]): RunAttachment[] {
  return [...turns].reverse().flatMap((t) => (t.attachments ?? []).map((a) => ({ ...a, runId: t.runId })));
}

// ── the capability ─────────────────────────────────────────────────────────

/** Who has a session open. */
export interface SessionHolder {
  runId: string;
  path: string;
}

/** A session held by one agent step, from `open` to `release`. */
export interface OpenSession {
  id: string;
  /** `null` on turn 0: the step's own `system` starts the thread. */
  system: string | null;
  /** The WHOLE thread; the step replays `messages.slice(replayFrom)`. */
  messages: StoredMessage[];
  turns: SessionTurn[];
  replayFrom: number;
  commit(turn: { system: string; messages: unknown[]; record: NewTurn }): Promise<SessionTurn>;
  release(): void;
}

/**
 * `ctx.services.sessions` — how a step reaches the session store. `open`
 * takes the session's lock and throws `session_busy:` when another step
 * holds it: two turns at once would both read the same thread and
 * interleave their appends. The lock is in-process, like everything that
 * tracks what is running (strut is single-process by design); a crash drops
 * every lock.
 */
export interface SessionsCapability {
  open(id: string, holder: SessionHolder): Promise<OpenSession>;
  /** Who holds `id` right now, if anyone. */
  holder(id: string): SessionHolder | undefined;
  /** The thread's turn lines alone, oldest first (`[]` for none), without
   *  holding it: what a step before the agent reads (`context/recent`). */
  turns(id: string): Promise<SessionTurn[]>;
}

export function sessionsCapability(store: SessionStore): SessionsCapability {
  const held = new Map<string, SessionHolder>();
  return {
    holder: (id) => held.get(id),
    turns: (id) => store.turns(checked(id)),
    async open(id, holder) {
      checked(id);
      const by = held.get(id);
      if (by) throw new Error(`session_busy: session "${id}" is in use by run ${by.runId} (${by.path})`);
      held.set(id, holder);
      const release = () => {
        if (held.get(id) === holder) held.delete(id);
      };
      try {
        const s = await store.load(id);
        return {
          id,
          system: s ? s.system : null,
          messages: s ? s.messages : [],
          turns: s ? s.turns : [],
          replayFrom: s ? s.replayFrom : 0,
          // Only while held: a turn its run let go of (a force-cancel,
          // run-control.ts) may still wake up, and must not write into a
          // thread the next turn now holds.
          commit: (turn) =>
            held.get(id) === holder
              ? store.appendTurn(id, turn)
              : Promise.reject(
                  new Error(`session_released: session "${id}" was let go when run ${holder.runId} ended; this turn is not kept`),
                ),
          release,
        };
      } catch (err) {
        release();
        throw err;
      }
    },
  };
}
