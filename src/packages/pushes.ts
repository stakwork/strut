/**
 * PUSHES (plans/private-registry.md §2): a release another strut sends this
 * box — a person's desktop, through its link — and the box's record of who
 * pushed what.
 *
 * Two channels, by these names: `main`, where a push lands once it is in,
 * and `stable`, what an admin released (a move of `stable`, nothing here).
 * What a MEMBER's push does is the publisher's `membersPush`
 * (src/packages/publisher.ts): `off` refuses it, `on` puts it on `main`,
 * `review` adds it to the catalog on no channel, yanked "waiting for
 * review" so no reader of "newest release" takes it, until an admin
 * merges it (`main` moved to it, the yank cleared) or declines it (the
 * yank says "declined"). The route decides who is a member: a person
 * token always is, since it never says its role here; full scope is the
 * admin, as `on`.
 *
 * A push is fast-forward only: it names the release it was built on
 * (`base`), and `main` must still hold it (or hold none of the package
 * when it names none). A merge checks the same, so a waiting push that
 * `main` moved past is never merged over the other change: its pusher
 * pulls and pushes again.
 *
 * The box never installs what is pushed: it holds the tree in its cache by
 * digest and serves it from the archive route, as any release it publishes.
 *
 * The RECORD (`<dataDir>/packages/pushes.json`) is the box's own file,
 * never the signed catalog: a catalog's seal says the box released it, and
 * a reader of a public catalog never learns a teammate's id.
 *
 * The REVIEW's diff is git's (`gitDiff`, ./repos.ts): the release it was
 * built on and the push, each written into a throwaway repository, in the
 * same shape a repo's edits are shown, so a host draws both alike.
 */
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { shellCapability, type ShellCapability } from "../capabilities.js";
import { git, gitOk } from "../steps/lib/git/_shared.js";
import { packTar, unpackArchive } from "./archive.js";
import type { CachedPackage, PackageCache } from "./cache.js";
import { PACKAGE_DIGEST } from "./format.js";
import { markRelease, publishRelease, type CatalogDeps, type CatalogFile } from "./publisher.js";
import { gitDiff, type RepoDiff } from "./repos.js";
import { packageTorrent } from "./torrent.js";

/** The channel a push lands on. */
export const PUSH_CHANNEL = "main";
/** The channel an admin releases to. */
export const RELEASE_CHANNEL = "stable";
/** The yank a push waiting for review carries, and a declined one's. */
export const WAITING = "waiting for review";
export const DECLINED = "declined";

export const PUSHES_FILE = "pushes.json";

export interface PushRecord {
  package: string;
  version: string;
  digest: string;
  /** The release on `main` it was built on; none for a package new to the box. */
  base?: string;
  /** Who pushed it: the request's actor (a person token's subject). */
  actor?: string;
  at: string;
  /** `main`: it went straight in; `waiting`: for an admin's review; `merged` / `declined`: decided. */
  state: "main" | "waiting" | "merged" | "declined";
  /** Who decided a reviewed push, and when. */
  by?: string;
  decidedAt?: string;
}

export interface PushOutcome {
  record: PushRecord;
  catalog: { key: string; seq: number; digest: string };
}

export interface PushesDeps {
  /** `<dataDir>/packages/pushes.json`. */
  file: string;
  cache: PackageCache;
  catalog: CatalogDeps;
  /** One package write at a time, with every other (createStrut's lock). */
  oneAtATime<T>(fn: () => Promise<T>): Promise<T>;
  /** A catalog was sealed: ping its subscribers, and the indexes when the
   *  public catalog changed (`publicBefore`, its digest before). */
  published?(file: CatalogFile, publicBefore: string | undefined): void;
  shell?: ShellCapability;
  now?: () => Date;
}

export interface Pushes {
  /** Every push here: waiting ones first, then newest first. */
  list(): Promise<PushRecord[]>;
  /** Take a package's tar: onto `main`, or held for review with `waiting`. */
  push(tar: Buffer, opts: { base?: string; actor?: string; waiting: boolean }): Promise<PushOutcome>;
  /** What a push changed since the release it was built on. */
  diff(digest: string): Promise<RepoDiff & { package: string; version: string; digest: string; base?: string }>;
  /** A waiting push onto `main`, behind the same fast-forward check. */
  merge(digest: string, opts: { actor?: string }): Promise<PushOutcome>;
  /** A waiting push left on no channel. */
  decline(digest: string, opts: { actor?: string }): Promise<PushOutcome>;
}

/** A push refused: `code` is the status's key; `current`, what `main` holds
 *  of the package when it is behind. */
export class PushRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly current?: string | null,
  ) {
    super(`${code}: ${message}`);
  }
}

const GIT_TIMEOUT = 120_000;
const IDENTITY = ["-c", "user.name=strut", "-c", "user.email=strut@localhost", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main"];

export function createPushes(deps: PushesDeps): Pushes {
  const shell = deps.shell ?? shellCapability();
  const now = () => (deps.now?.() ?? new Date()).toISOString();

  const read = async (): Promise<PushRecord[]> => {
    try {
      return ((JSON.parse(await readFile(deps.file, "utf8")) as { pushes?: PushRecord[] }).pushes ?? []);
    } catch (err: any) {
      if (err?.code === "ENOENT") return [];
      throw err;
    }
  };
  /** Every write is inside `oneAtATime`: no two at once. */
  const write = async (pushes: PushRecord[]) => {
    await mkdir(dirname(deps.file), { recursive: true });
    const tmp = `${deps.file}.${randomBytes(4).toString("hex")}`;
    await writeFile(tmp, JSON.stringify({ pushes }, null, 2));
    await rename(tmp, deps.file);
  };
  const recordOf = async (digest: string): Promise<{ all: PushRecord[]; rec: PushRecord }> => {
    if (!PACKAGE_DIGEST.test(digest)) throw new PushRefusal("release_invalid", "a release is named by its digest, sha256:<64 hex>");
    const all = await read();
    const rec = all.find((r) => r.digest === digest);
    if (!rec) throw new PushRefusal("release_unknown", `no push of ${digest} here`);
    return { all, rec };
  };
  const onMain = async (pkg: string): Promise<string | undefined> => (await deps.catalog.catalogs.current())?.card.channels?.[PUSH_CHANNEL]?.[pkg];
  /** `main` must hold the release the push was built on, or none of it when it names none. */
  const fastForward = async (pkg: string, base: string | undefined) => {
    const current = await onMain(pkg);
    if (current === base) return;
    throw new PushRefusal(
      "release_behind",
      current ? `${PUSH_CHANNEL} holds ${pkg} at ${current}${base ? `, not ${base}` : ""}: pull it and push again` : `${PUSH_CHANNEL} holds no ${pkg}, so a push of it names no base`,
      current ?? null,
    );
  };
  const outcome = (record: PushRecord, file: CatalogFile): PushOutcome => ({ record, catalog: { key: file.card.key, seq: file.card.seq, digest: file.digest } });
  const publicNow = async () => (await deps.catalog.publicCatalogs.current())?.digest;

  /** The tar read into the cache by its own digest (computed here). */
  const take = async (tar: Buffer): Promise<CachedPackage> => {
    const scratch = join(deps.cache.root, ".scratch", `push-${randomBytes(8).toString("hex")}`);
    await mkdir(scratch, { recursive: true });
    try {
      await unpackArchive(tar, scratch);
      return await deps.cache.putDir(scratch);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };

  /** Each file of a cached package copied under `into`. */
  const copyTree = async (pkg: CachedPackage, into: string) => {
    for (const f of pkg.files) {
      const to = join(into, ...f.split("/"));
      await mkdir(dirname(to), { recursive: true });
      await copyFile(join(pkg.dir, ...f.split("/")), to);
    }
  };

  return {
    async list() {
      const all = await read();
      const newest = [...all].reverse();
      return [...newest.filter((r) => r.state === "waiting"), ...newest.filter((r) => r.state !== "waiting")];
    },

    async push(tar, opts) {
      if (opts.base !== undefined && !PACKAGE_DIGEST.test(opts.base)) throw new PushRefusal("release_invalid", "base is the digest of the release it was built on, sha256:<64 hex>");
      const pkg = await take(tar);
      const name = pkg.manifest.package;
      if (pkg.manifest.bundle) throw new PushRefusal("release_refused", `${name} is a bundle: a bundle is followed from its repository, never pushed`);
      return deps.oneAtATime(async () => {
        const { info } = await deps.catalog.publisher.ensure();
        if (info.name && name.split("/")[0] !== info.name) {
          throw new PushRefusal("release_refused", `${name} is not under this strut server's publisher ${info.name}: a package pushed here is named ${info.name}/<name>`);
        }
        const all = await read();
        if (all.some((r) => r.digest === pkg.digest && r.state === "waiting")) throw new PushRefusal("release_present", `${name} at ${pkg.digest} waits for review already`);
        const current = await onMain(name);
        if (current === pkg.digest) throw new PushRefusal("release_present", `${PUSH_CHANNEL} holds ${name} at ${pkg.digest} already: nothing changed`);
        await fastForward(name, opts.base);
        // A subscriber reads a required package from this same catalog, or
        // from a source anyone can read.
        const card = (await deps.catalog.catalogs.current())?.card;
        const missing = (pkg.manifest.requires?.packages ?? [])
          .filter((r) => !card?.packages[r.package]?.releases.some((x) => x.digest === r.digest) && !/^(git\+|pk:)/.test(r.source ?? ""))
          .map((r) => `${r.package} at ${r.digest}`);
        if (missing.length) throw new PushRefusal("release_requirement", `${name} requires ${missing.join(", ")}, which this catalog does not hold: push ${missing.length === 1 ? "it" : "them"} first`);
        const torrent = packageTorrent(pkg.digest, await packTar(pkg.dir, pkg.files));
        const publicBefore = await publicNow();
        const file = await publishRelease(deps.catalog, {
          manifest: pkg.manifest,
          digest: pkg.digest,
          tar: { sha256: torrent.sha256, infohash: torrent.infohash },
          ...(opts.waiting ? { yanked: WAITING } : { channel: PUSH_CHANNEL }),
        });
        const record: PushRecord = {
          package: name,
          version: pkg.manifest.version,
          digest: pkg.digest,
          ...(opts.base ? { base: opts.base } : {}),
          ...(opts.actor ? { actor: opts.actor } : {}),
          at: now(),
          state: opts.waiting ? "waiting" : "main",
        };
        await write([...all, record]);
        deps.published?.(file, publicBefore);
        return outcome(record, file);
      });
    },

    async diff(digest) {
      const { rec } = await recordOf(digest);
      const after = await deps.cache.get(rec.digest);
      if (!after) throw new PushRefusal("release_missing", `${rec.package} at ${rec.digest} is no longer in this strut server's cache`);
      const before = rec.base ? await deps.cache.get(rec.base) : undefined;
      if (rec.base && !before) throw new PushRefusal("release_missing", `the release ${rec.package} was built on, ${rec.base}, is no longer in this strut server's cache`);
      // The release it was built on committed, the push staged over it.
      const scratch = join(deps.cache.root, ".scratch", `diff-${randomBytes(8).toString("hex")}`);
      await mkdir(scratch, { recursive: true });
      const ok = (args: string[]) => gitOk(shell, [...IDENTITY, ...args], { cwd: scratch, timeoutMs: GIT_TIMEOUT });
      try {
        await ok(["init", "-q"]);
        if (before) await copyTree(before, scratch);
        await ok(["add", "-A"]);
        await ok(["commit", "-q", "--allow-empty", "-m", "base"]);
        await git(shell, ["rm", "-rq", "--ignore-unmatch", "."], { cwd: scratch, timeoutMs: GIT_TIMEOUT });
        await copyTree(after, scratch);
        await ok(["add", "-A"]);
        const diff = await gitDiff(ok, ["--cached", "HEAD"], ".");
        return { package: rec.package, version: rec.version, digest: rec.digest, ...(rec.base ? { base: rec.base } : {}), ...diff };
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },

    async merge(digest, opts) {
      return deps.oneAtATime(async () => {
        const { all, rec } = await recordOf(digest);
        if (rec.state !== "waiting") throw new PushRefusal("release_not_waiting", `${rec.package} at ${rec.digest} is ${rec.state}, not waiting for review`);
        await fastForward(rec.package, rec.base);
        const publicBefore = await publicNow();
        const file = await markRelease(deps.catalog, { package: rec.package, digest: rec.digest, yanked: null, channel: PUSH_CHANNEL });
        const next: PushRecord = { ...rec, state: "merged", ...(opts.actor ? { by: opts.actor } : {}), decidedAt: now() };
        await write(all.map((r) => (r === rec ? next : r)));
        deps.published?.(file, publicBefore);
        return outcome(next, file);
      });
    },

    async decline(digest, opts) {
      return deps.oneAtATime(async () => {
        const { all, rec } = await recordOf(digest);
        if (rec.state !== "waiting") throw new PushRefusal("release_not_waiting", `${rec.package} at ${rec.digest} is ${rec.state}, not waiting for review`);
        const publicBefore = await publicNow();
        const file = await markRelease(deps.catalog, { package: rec.package, digest: rec.digest, yanked: DECLINED });
        const next: PushRecord = { ...rec, state: "declined", ...(opts.actor ? { by: opts.actor } : {}), decidedAt: now() };
        await write(all.map((r) => (r === rec ? next : r)));
        deps.published?.(file, publicBefore);
        return outcome(next, file);
      });
    },
  };
}
