/**
 * AN APP'S NEW NAME. An app made here (`my-game`) that its person publishes
 * to a linked server becomes the team's app there and here
 * (`acme/my-game/my-game`, src/packages/publish-app.ts): one app, under one
 * name, with everything it had. `apps.move` (./apps.ts) moves it; this is
 * the record of what moved where, and the files kept beside its own.
 *
 * The old name goes on meaning the app: a page still open, a chat's link and
 * an id its data holds all find it (`now`), and a publish under it is
 * refused with the new one, so nobody starts a second copy by habit. Deleting
 * the app frees the name.
 *
 * `<dataDir>/app-moves.json`, `{ "<old>": "<new>" }`, read once: this
 * process is its only writer.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { moveJobs } from "../jobs.js";
import { APP_NAMESPACE, encodeId } from "../session-store.js";
import { appDir } from "./files.js";

export const APP_MOVES_FILE = "app-moves.json";

export interface AppMoves {
  /** The name `app` goes by now: itself, unless it moved. */
  now(app: string): string;
  /** The names `app` had before. */
  was(app: string): string[];
  add(from: string, to: string): Promise<void>;
  /** `app` is gone: the names it had are free again. */
  forget(app: string): Promise<void>;
}

/** The moves on file, or in memory with none. */
export function appMoves(dataDir?: string): AppMoves {
  const file = dataDir ? join(dataDir, APP_MOVES_FILE) : undefined;
  const moves = new Map<string, string>(file && existsSync(file) ? Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, string>) : []);
  const write = async () => {
    if (!file) return;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(Object.fromEntries(moves), null, 2));
    await rename(`${file}.tmp`, file);
  };
  return {
    now: (app) => moves.get(app) ?? app,
    was: (app) => [...moves].filter(([, to]) => to === app).map(([from]) => from),
    async add(from, to) {
      // One hop: what had moved to `from` goes by the newest name too.
      for (const [old, at] of moves) if (at === from) moves.set(old, to);
      moves.set(from, to);
      await write();
    },
    async forget(app) {
      const gone = [...moves].filter(([, to]) => to === app);
      if (!gone.length) return;
      for (const [from] of gone) moves.delete(from);
      await write();
    },
  };
}

/** `from`'s versions' files (its directories, their history) moved into
 *  `to`'s folder, `at` being where the store keeps one of `from`'s versions.
 *  Its database and its viewers' state have movers of their own (./data.ts,
 *  ./workers-app.ts), its use starts over, and the folder of an app named
 *  under it (`my-game/other`) stays. */
export async function moveAppFiles(at: string, from: string, to: string): Promise<void> {
  const src = dirname(at);
  const dst = appDir(join(src, ...from.split("/").map(() => "..")), to);
  for (const entry of await readdir(src).catch(() => [] as string[])) {
    if (!/^v\d+$/.test(entry) && entry !== ".objects" && entry !== ".trees") continue;
    if (existsSync(join(dst, entry))) continue;
    await mkdir(dst, { recursive: true });
    await rename(join(src, entry), join(dst, entry));
  }
}

/** What is kept under an app's ids (`app/<name>/…`): its jobs, with the
 *  files its people put in them, and its chats. `others`: the apps named
 *  under `from`, whose ids begin the same way and stay. */
export async function moveAppIds(dataDir: string, from: string, to: string, others: readonly string[] = []): Promise<void> {
  const [old, next] = [`${APP_NAMESPACE}${from}/`, `${APP_NAMESPACE}${to}/`];
  const moves = (id: string) => (id.startsWith(old) && !others.some((o) => id.startsWith(`${APP_NAMESPACE}${o}/`)) ? next + id.slice(old.length) : undefined);
  await moveJobs(dataDir, moves);
  // A chat: its thread's folder, and the conversation's record beside the others.
  const threads = join(dataDir, "sessions");
  for (const entry of await readdir(threads).catch(() => [] as string[])) {
    const id = decoded(entry);
    const at = id && moves(id);
    if (at && !existsSync(join(threads, encodeId(at)))) await rename(join(threads, entry), join(threads, encodeId(at)));
  }
  const records = join(dataDir, "conversations", "sessions");
  for (const entry of await readdir(records).catch(() => [] as string[])) {
    const id = entry.endsWith(".json") ? decoded(entry.slice(0, -".json".length)) : undefined;
    const at = id && moves(id);
    if (!at || existsSync(join(records, `${encodeId(at)}.json`))) continue;
    const rec = JSON.parse(await readFile(join(records, entry), "utf8")) as Record<string, unknown>;
    await writeFile(join(records, `${entry}.tmp`), JSON.stringify({ ...rec, id: at }), { mode: 0o600 });
    await rename(join(records, `${entry}.tmp`), join(records, entry));
    await rename(join(records, entry), join(records, `${encodeId(at)}.json`));
  }
}

const decoded = (name: string): string | undefined => {
  try {
    return decodeURIComponent(name);
  } catch {
    return undefined; // not a name strut wrote
  }
};
