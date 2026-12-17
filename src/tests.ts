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

interface TestsFile {
  tests: Array<TestRecord & { tokenHash: string }>;
  cleared: ClearedPerson[];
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
  // Every test person, for the payer's doors: asked synchronously, often.
  let people = new Set<string>();
  const index = () => {
    people = new Set(state.tests.flatMap((t) => t.people));
  };
  index();
  // One write at a time, in order.
  let writing: Promise<void> = Promise.resolve();
  const save = () => {
    state.cleared = state.cleared.filter((c) => c.until > now());
    index();
    if (!file) return Promise.resolve();
    const body = JSON.stringify(state, null, 2);
    writing = writing.then(async () => {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, body, { mode: 0o600 });
      await rename(tmp, file);
    });
    return writing;
  };
  const view = ({ tokenHash: _, ...t }: TestRecord & { tokenHash: string }): TestRecord => ({ ...t, people: [...t.people] });
  const isLive = (t: TestRecord) => Date.parse(t.until) > now();
  // A person joins one test once, even when two sign-ups race.
  let joining: Promise<unknown> = Promise.resolve();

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
    signUp(token, actor, known) {
      const go = async (): Promise<{ test: TestRecord } | { skipped: "no-token" | "not-live" | "known" | "already" }> => {
        if (!token) return { skipped: "no-token" };
        const h = hashOf(token.trim());
        const t = state.tests.find((x) => x.tokenHash === h);
        if (!t || !isLive(t)) return { skipped: "not-live" };
        if (people.has(actor)) return { skipped: "already" };
        if (await known(actor)) return { skipped: "known" };
        t.people.push(actor);
        await save();
        return { test: view(t) };
      };
      const p = joining.then(go, go);
      joining = p.catch(() => undefined);
      return p;
    },
    isTestPerson(actor) {
      return !!actor && people.has(actor);
    },
    async remove(id, sessionMs) {
      const i = state.tests.findIndex((x) => x.id === id);
      if (i < 0) return undefined;
      const [t] = state.tests.splice(i, 1);
      const at = now();
      for (const actor of t!.people) state.cleared.push({ actor, at, until: at + sessionMs });
      await save();
      return view(t!);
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
