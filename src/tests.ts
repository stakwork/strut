/**
 * TESTS (plans/scale-tests.md item 4, rulings 5 to 7): a load test is a
 * record on the box under test, `{ id, by, address, until, people }`.
 *
 * - An ADMIN starts one (`POST /tests { minutes, address? }`) and is answered
 *   its token, once: only its hash is kept. `address` is stored for item 5.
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
import { rename, writeFile } from "node:fs/promises";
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
  /** The address its requests come from (item 5 reads it). */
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
  /** What each test person created in the graph, as it was written: what
   *  DELETE erases (on Neo4j most types keep no `created_by`). */
  wrote?: Record<string, WroteRecord[]>;
}

export interface Tests {
  /** A new test, and its token: the only time the token is told. */
  create(o: { by: string; minutes: number; address?: string }): Promise<{ test: TestRecord; token: string }>;
  get(id: string): Promise<TestRecord | undefined>;
  list(): Promise<TestRecord[]>;
  /** The live test a token names (not past `until`), or undefined. */
  live(token: string | undefined): Promise<TestRecord | undefined>;
  /** A sign-up of `actor` carrying `token`: adds them to the token's live
   *  test when this box has never seen them. The test they joined, or why
   *  not. */
  signUp(token: string | undefined, actor: string, known: (actor: string) => Promise<boolean>): Promise<{ test: TestRecord } | { skipped: "no-token" | "not-live" | "known" | "already" }>;
  /** Is `actor` one of a test's people (live or ended, until deleted)? */
  isTestPerson(actor: string | undefined): boolean;
  /** Forget a test after its cleanup; its people become `cleared` until
   *  `sessionMs` has passed. */
  remove(id: string, sessionMs: number): Promise<TestRecord | undefined>;
  /** Was this session of `actor` (ending at `exp`, lasting `sessionMs`)
   *  started before they were cleared? */
  clearedSession(actor: string | undefined, exp: number, sessionMs: number): boolean;
  /** Note a graph write `by` made, when `by` is a test person. */
  wrote(by: string, w: WroteRecord): void;
  /** What these people created in the graph. */
  wroteBy(people: readonly string[]): WroteRecord[];
  /** When the records as they are now are on disk (a sign-up never waits
   *  on its write). */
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
      state = { tests: Array.isArray(raw.tests) ? raw.tests : [], cleared: Array.isArray(raw.cleared) ? raw.cleared : [], ...(raw.wrote && typeof raw.wrote === "object" ? { wrote: raw.wrote } : {}) };
    } catch (err) {
      console.error(`[tests] ${file} could not be read; starting empty:`, err);
    }
  }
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
    async remove(id, sessionMs) {
      const i = state.tests.findIndex((x) => x.id === id);
      if (i < 0) return undefined;
      const [t] = state.tests.splice(i, 1);
      const at = now();
      for (const actor of t!.people) {
        state.cleared.push({ actor, at, until: at + sessionMs });
        if (state.wrote) delete state.wrote[actor];
      }
      index();
      await save();
      return view(t!);
    },
    wrote(by, w) {
      if (!people.has(by)) return;
      const mine = ((state.wrote ??= {})[by] ??= []);
      mine.push({ kind: w.kind, ref_id: w.ref_id, ...(w.namespace ? { namespace: w.namespace } : {}) });
      void save().catch((err) => console.error(`[tests] ${file} was not written:`, err));
    },
    wroteBy(who) {
      return who.flatMap((p) => state.wrote?.[p] ?? []);
    },
    saved() {
      return (next ?? running ?? Promise.resolve()).catch(() => undefined);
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
