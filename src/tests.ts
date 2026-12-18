/**
 * TESTS (plans/scale-tests.md item 4, rulings 5 to 7): a load test is a
 * record on the box under test, `{ id, by, address, until, people }`.
 *
 * - An ADMIN starts one (`POST /tests { minutes, address? }`) and is answered
 *   its token, once: only its hash is kept. `address` is the address its
 *   requests come from (the POST's own when none is given).
 * - THE PASS (item 5): while it is live, a request carrying its token FROM
 *   ITS ADDRESS skips the per-address budgets (`passes`), and its people
 *   (while it is live: `inLiveTest`) skip the per-person daily caps. The box's own limits hold. Read on every
 *   request, never cached: at `until` or DELETE the budgets apply again.
 * - A sign-up carrying a live token (`x-strut-test`) makes that person one of
 *   its PEOPLE, but only a person this box has never seen (`known`): the
 *   cleanup deletes what a test person did, so a real person's data is never
 *   in its reach. An expired token adds no one. Test people stay visitors.
 * - Test people are NEVER PAID: `isTestPerson` is what every door that sends
 *   sats asks before the payer (docs/payments.md "Test people"). Their
 *   earnings are still counted. A test past `until` adds no one, and its
 *   people stay never-paid until it is deleted.
 * - DELETE clears what they did (src/test-cleanup.ts) and forgets the test.
 *   Their sessions are signed tokens, not records: each cleared person is
 *   kept in `cleared` until any session they held before has expired, and a
 *   session started before the clearing is refused (`clearedSession`).
 *
 * One JSON file under the data dir (`tests.json`), memory where the run
 * store is. A handful of records: read whole, written whole.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** The header a test's token rides in (src/scale/replay.ts sends it). */
export const TEST_HEADER = "x-strut-test";
/** Where the records are kept, under the data dir. */
export const TESTS_FILE = "tests.json";
/** The longest a test may last. */
export const TEST_MINUTES_MAX = 24 * 60;
const TOKEN_PREFIX = "strut-test.";

export interface TestRecord {
  id: string;
  /** Who started it: the admin's actor, or `key` for the deployment key. */
  by: string;
  /** The address its requests come from: what `passes` holds the token to. */
  address?: string;
  /** ISO time its token stops adding people. */
  until: string;
  createdAt: string;
  /** Its test people, in the order they signed up. */
  people: string[];
}

/** A cleared person: a session they started at or before `at` is refused
 *  until `until`, when every such session has expired. */
export interface ClearedPerson {
  actor: string;
  at: number;
  until: number;
}

/** A node or an edge a test person's call created (src/graph/written.ts). */
export interface WroteRecord {
  kind: "node" | "edge";
  ref_id: string;
  namespace?: string;
}

interface TestsFile {
  tests: Array<TestRecord & { tokenHash: string }>;
  cleared: ClearedPerson[];
}

/** What test people created in the graph, one JSON line each `{ by, kind,
 *  ref_id, namespace? }`, beside tests.json: appended as it is written, read
 *  only at DELETE. Never in tests.json, which is rewritten whole. */
export const WROTE_FILE = "tests-wrote.jsonl";

export interface Tests {
  /** A new test, and its token: the only time the token is told. */
  create(o: { by: string; minutes: number; address?: string }): Promise<{ test: TestRecord; token: string }>;
  /** A test of one new person for a test's REPLAY (plans/job-evals.md item
   *  2): the record is the replay's (`id` its sample), its token never told,
   *  so no one signs up to it. The person, a new actor this box has never
   *  seen. */
  replayPerson(o: { sample: string; by: string; minutes: number }): Promise<string>;
  get(id: string): Promise<TestRecord | undefined>;
  list(): Promise<TestRecord[]>;
  /** The live test a token names (not past `until`), or undefined. */
  live(token: string | undefined): Promise<TestRecord | undefined>;
  /** Does `token` name a live test whose address is `address`? Then the
   *  request skips the per-address budgets. Synchronous: asked per request. */
  passes(token: string | undefined, address: string): boolean;
  /** A sign-up of `actor` carrying `token`: adds them to the token's live
   *  test when this box has never seen them. The test they joined, or why
   *  not. */
  signUp(token: string | undefined, actor: string, known: (actor: string) => Promise<boolean>): Promise<{ test: TestRecord } | { skipped: "no-token" | "not-live" | "known" | "already" }>;
  /** Is `actor` one of a test's people (live or ended, until deleted)? */
  isTestPerson(actor: string | undefined): boolean;
  /** Is `actor` one of a LIVE test's people? Then no per-person daily cap
   *  holds them; at `until` or DELETE the caps hold again. */
  inLiveTest(actor: string | undefined): boolean;
  /** Forget a test after its cleanup; its people become `cleared` until
   *  `sessionMs` has passed. */
  remove(id: string, sessionMs: number): Promise<TestRecord | undefined>;
  /** Was this session of `actor` (ending at `exp`, lasting `sessionMs`)
   *  started before they were cleared? */
  clearedSession(actor: string | undefined, exp: number, sessionMs: number): boolean;
  /** Note a graph write `by` made, when `by` is a test person: one line
   *  appended to `tests-wrote.jsonl`, never a rewrite. */
  wrote(by: string, w: WroteRecord): void;
  /** What these people created in the graph (DELETE reads it). */
  wroteBy(people: readonly string[]): Promise<WroteRecord[]>;
  /** When the records and the graph-write lines as they are now are on
   *  disk (a sign-up or a graph write never waits on its own). */
  saved(): Promise<void>;
  /** Is anyone cleared now (so a request's session is worth reading)? */
  anyCleared(): boolean;
}

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");

export function testsPath(dataDir: string): string {
  return join(dataDir, TESTS_FILE);
}

/** The tests on `file` (undefined: memory alone). */
export function createTests(file?: string, o: { now?: () => number } = {}): Tests {
  const now = o.now ?? Date.now;
  let state: TestsFile = { tests: [], cleared: [] };
  if (file && existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<TestsFile>;
      state = { tests: Array.isArray(raw.tests) ? raw.tests : [], cleared: Array.isArray(raw.cleared) ? raw.cleared : [] };
    } catch (err) {
      console.error(`[tests] ${file} could not be read; starting empty:`, err);
    }
  }
  // What test people created in the graph: appended, read only at DELETE.
  type WroteLine = WroteRecord & { by: string };
  const wroteFile = file ? join(dirname(file), WROTE_FILE) : undefined;
  const wroteMemory: WroteLine[] = [];
  let appending: Promise<unknown> = Promise.resolve();
  const parse = (text: string): WroteLine[] => {
    const out: WroteLine[] = [];
    for (const l of text.split("\n")) {
      if (!l) continue;
      try {
        out.push(JSON.parse(l) as WroteLine);
      } catch {
        // A line cut by a crash mid-append: skipped.
      }
    }
    return out;
  };
  const readWrote = async (): Promise<WroteLine[]> => {
    if (!wroteFile) return [...wroteMemory];
    await appending;
    return parse(await readFile(wroteFile, "utf8").catch(() => ""));
  };
  /** A deleted test's people's lines go: the one rewrite, at DELETE, in
   *  the appends' own order, so none appended meanwhile is lost. */
  const dropWrote = async (gone: ReadonlySet<string>) => {
    if (!wroteFile) {
      for (let i = wroteMemory.length - 1; i >= 0; i--) if (gone.has(wroteMemory[i]!.by)) wroteMemory.splice(i, 1);
      return;
    }
    const done = appending.then(async () => {
      const left = parse(await readFile(wroteFile, "utf8").catch(() => "")).filter((l) => !gone.has(l.by));
      const tmp = `${wroteFile}.${process.pid}.tmp`;
      await writeFile(tmp, left.map((l) => `${JSON.stringify(l)}\n`).join(""), { mode: 0o600 });
      await rename(tmp, wroteFile);
    });
    appending = done.catch(() => undefined);
    await done;
  };
  // Every test person, for the payer's doors: asked synchronously, often.
  let people = new Set<string>();
  const index = () => {
    people = new Set(state.tests.flatMap((t) => t.people));
  };
  index();
  // tests.json is written whole, at most one write in flight and one more
  // behind it with the latest state: a burst of sign-ups is one or two
  // rewrites, never one each. `save` answers when the state as it is now is
  // on disk; a sign-up never waits on it.
  let running: Promise<void> | null = null;
  let next: Promise<void> | null = null;
  const writeNow = async () => {
    const body = JSON.stringify(state, null, 2);
    mkdirSync(dirname(file!), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, file!);
  };
  const start = () => (running = writeNow().finally(() => (running = null)));
  const save = (): Promise<void> => {
    state.cleared = state.cleared.filter((c) => c.until > now());
    if (!file) return Promise.resolve();
    if (next) return next;
    if (!running) return start();
    next = running.catch(() => undefined).then(() => {
      next = null;
      return start();
    });
    return next;
  };
  const view = ({ tokenHash: _, ...t }: TestRecord & { tokenHash: string }): TestRecord => ({ ...t, people: [...t.people] });
  const isLive = (t: TestRecord) => Date.parse(t.until) > now();

  return {
    async create({ by, minutes, address }) {
      const token = `${TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
      const at = now();
      const rec = { id: randomUUID(), by, ...(address ? { address } : {}), until: new Date(at + minutes * 60_000).toISOString(), createdAt: new Date(at).toISOString(), people: [] as string[], tokenHash: hashOf(token) };
      state.tests.push(rec);
      await save();
      return { test: view(rec), token };
    },
    async replayPerson({ sample, by, minutes }) {
      const actor = `replay-${randomUUID()}`;
      const at = now();
      state.tests.push({ id: sample, by, until: new Date(at + minutes * 60_000).toISOString(), createdAt: new Date(at).toISOString(), people: [actor], tokenHash: hashOf(randomBytes(24).toString("base64url")) });
      people.add(actor);
      await save();
      return actor;
    },
    async get(id) {
      const t = state.tests.find((x) => x.id === id);
      return t ? view(t) : undefined;
    },
    async list() {
      return state.tests.map(view);
    },
    async live(token) {
      if (!token || !token.startsWith(TOKEN_PREFIX)) return undefined;
      const h = hashOf(token);
      const t = state.tests.find((x) => x.tokenHash === h);
      return t && isLive(t) ? view(t) : undefined;
    },
    passes(token, address) {
      if (!token || !state.tests.length) return false;
      const h = hashOf(token.trim());
      return state.tests.some((t) => t.tokenHash === h && t.address === address && isLive(t));
    },
    async signUp(token, actor, known) {
      if (!token) return { skipped: "no-token" };
      const h = hashOf(token.trim());
      const live = () => state.tests.find((x) => x.tokenHash === h && isLive(x));
      if (!live()) return { skipped: "not-live" };
      if (people.has(actor)) return { skipped: "already" };
      if (await known(actor)) return { skipped: "known" };
      // One synchronous step from here: two sign-ups of one person, or of
      // many, never interleave, so no one is added twice. No queue.
      const t = live();
      if (!t) return { skipped: "not-live" };
      if (people.has(actor)) return { skipped: "already" };
      t.people.push(actor);
      people.add(actor);
      void save().catch((err) => console.error(`[tests] ${file} was not written:`, err));
      return { test: view(t) };
    },
    isTestPerson(actor) {
      return !!actor && people.has(actor);
    },
    inLiveTest(actor) {
      return !!actor && people.has(actor) && state.tests.some((t) => isLive(t) && t.people.includes(actor));
    },
    async remove(id, sessionMs) {
      const i = state.tests.findIndex((x) => x.id === id);
      if (i < 0) return undefined;
      const [t] = state.tests.splice(i, 1);
      const at = now();
      for (const actor of t!.people) state.cleared.push({ actor, at, until: at + sessionMs });
      index();
      await save();
      await dropWrote(new Set(t!.people));
      return view(t!);
    },
    wrote(by, w) {
      if (!people.has(by)) return;
      const line: WroteLine = { by, kind: w.kind, ref_id: w.ref_id, ...(w.namespace ? { namespace: w.namespace } : {}) };
      if (!wroteFile) {
        wroteMemory.push(line);
        return;
      }
      const text = `${JSON.stringify(line)}\n`;
      appending = appending.then(() => {
        mkdirSync(dirname(wroteFile), { recursive: true });
        return appendFile(wroteFile, text, { mode: 0o600 });
      }).catch((err) => console.error(`[tests] ${wroteFile} was not appended to:`, err));
    },
    async wroteBy(who) {
      const set = new Set(who);
      return (await readWrote()).filter((l) => set.has(l.by)).map(({ by: _, ...w }) => w);
    },
    async saved() {
      await Promise.all([(next ?? running ?? Promise.resolve()).catch(() => undefined), appending]);
    },
    anyCleared() {
      return state.cleared.some((c) => c.until > now());
    },
    clearedSession(actor, exp, sessionMs) {
      if (!actor || !state.cleared.length) return false;
      const started = exp - sessionMs;
      return state.cleared.some((c) => c.actor === actor && c.until > now() && started <= c.at);
    },
  };
}
