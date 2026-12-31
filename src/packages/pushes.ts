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
 * token is, unless its link is an admin's; full scope is the admin, as `on`.
 *
 * A push is fast-forward only: it names the release it was built on
 * (`base`), and `main` must still hold it (or hold none of the package
 * when it names none). A merge checks the same, so a waiting push that
 * `main` moved past is never merged over the other change: its pusher
 * pulls and pushes again.
 *
 * The box holds what is pushed in its cache by digest and serves it from the
 * archive route, as any release it publishes. It runs it only when the push
 * asks (`run`: an app published to it, ./publish-app.ts), once it is on
 * `main`: at once, or at the merge.
 *
 * The RECORD (`<dataDir>/packages/pushes.json`) is the box's own file,
 * never the signed catalog: a catalog's seal says the box released it, and
 * a reader of a public catalog never learns a teammate's id.
 *
 * The REVIEW's diff is git's (`gitDiff`, ./repos.ts): the release it was
 * built on and the push, each written into a throwaway repository, in the
 * same shape a repo's edits are shown, so a host draws both alike.
 *
 * The SENDING side (`createPushSender`, §2.6 and §3) is the person's own
 * strut: `POST /packages/push { peer, package, version?, …picks }`. It
 * first takes the team's latest by the sync the poll runs, then builds the
 * package as this workspace has it (the picks default to everything under
 * its prefix, and the Concept pages and types the release it came from
 * carries) and sends its tar through the peer, as the request's person
 * reaches it, naming as `base` the release the subscription installed. In:
 * the subscription that follows the package (made, `{ peer, channel:
 * "main", package }`, when none does) notes the digest and syncs.
 *
 * Nothing is merged and nothing waits in conflict: the rules are the
 * install's, for a team's subscription (`InstallOptions.team`, ./install.ts).
 * A release that changes an item edited here wins, and the edit is SET
 * ASIDE in the item's history, so an edit here is always made on what is
 * installed; a push whose sync set one aside stops and names it. A LOCKED
 * edit stays active instead, and its push must name it (`replace`): it
 * replaces the team's change. `changes` is the one list of what is edited,
 * new, set aside and locked here; the card, the push and the lock read it.
 */
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { shellCapability, type ShellCapability } from "../capabilities.js";
import { peerIdProblem, type PeersCapability } from "../peers.js";
import { git, gitOk } from "../steps/lib/git/_shared.js";
import { packTar, unpackArchive } from "./archive.js";
import type { BuildRequest, BuildResult } from "./build.js";
import type { CachedPackage, PackageCache } from "./cache.js";
import type { InstalledPackage } from "./installed.js";
import type { Subscriptions, SyncOutcome } from "./subscriptions.js";
import { MANIFEST_FILE, PACKAGE_DIGEST } from "./format.js";
import { markRelease, publishRelease, type CatalogDeps, type CatalogFile } from "./publisher.js";
import { gitDiff, type RepoDiff } from "./repos.js";
import { packageTorrent } from "./torrent.js";

/** The channel a push lands on. */
export const PUSH_CHANNEL = "main";
/** A push's message on `POST /packages/releases`, URI-encoded (a header
 *  carries no line break): a follower's Commit… (package-homes §2.5). */
export const RELEASE_MESSAGE_HEADER = "x-strut-message";
/** The channel an admin releases to (kept beside the store's, src/packages/publisher.ts). */
export { RELEASE_CHANNEL } from "./publisher.js";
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
  /** What changed, in the committer's words: a Commit…'s message. Never in
   *  the signed catalog (package-homes Decided 21). */
  message?: string;
  at: string;
  /** Its sender asked that this server run it too (an app published here:
   *  ./publish-app.ts): the yes that lets it in opens it as well. */
  run?: true;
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
  push(tar: Buffer, opts: { base?: string; actor?: string; message?: string; waiting: boolean; run?: boolean }): Promise<PushOutcome>;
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
    /** The status the box answered, when this relays its refusal. */
    readonly status?: number,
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
        // Any name: a box keeps a package under a name it doesn't hold
        // (package-homes Decided 36); only the store binds one (publisher.ts).
        await deps.catalog.publisher.ensure();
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
          ...(opts.message?.trim() ? { message: opts.message.trim() } : {}),
          at: now(),
          ...(opts.run ? { run: true as const } : {}),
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

// ── the sending side: the person's own strut ─────────────────────────────

/** The picks a push takes, as `POST /packages/build` does; the version and
 *  the rest default from the release it came from. */
export type PushPicks = Omit<BuildRequest, "package" | "version">;

/** One of a person's changes to a team's package (§3). */
export interface PackageChange {
  kind: "workflow" | "step" | "app" | "concept";
  name: string;
  /** `edited`: an item of the package, changed here. `new`: made here under
   *  its name. `set-aside`: an edit here that a release replaced; the
   *  team's version is active and the edit is in the item's history. */
  change: "edited" | "new" | "set-aside";
  /** An edit that stays active when a release changes the item. */
  locked?: true;
  /** An edit kept (locked) through a release that changed the item: a push
   *  of it replaces the team's change. */
  replaces?: true;
  /** `set-aside`: the edit's version (a Concept page has none), and when. */
  version?: string;
  at?: string;
}

export interface PackageChanges {
  package: string;
  /** The team's subscription that installed it here, and its peer. */
  subscription?: string;
  peer?: string;
  items: PackageChange[];
}

export interface PushSenderDeps {
  /** Build the package as this workspace has it (createStrut: `buildPackage`
   *  under the package lock). */
  build(req: BuildRequest): Promise<BuildResult>;
  /** The workflows, custom steps and apps this workspace holds under a prefix. */
  under(prefix: string): Promise<{ workflows: string[]; steps: string[]; apps: string[] }>;
  installed(): Promise<InstalledPackage[]>;
  cache: PackageCache;
  subscriptions: Subscriptions;
  /** The peers as a person reaches them (their own token, else the box's). */
  peers(actor?: string): PeersCapability;
  /** This box's own pushes: Commit… here (package-homes §2.2) puts a release
   *  on the box's own latest as a push from elsewhere lands there. Without
   *  it, nothing commits here. */
  box?: Pushes;
}

export interface SendOutcome {
  package: string;
  version: string;
  digest: string;
  /** `main`: it is on the team's latest; `waiting`: for an admin's review. */
  state: "main" | "waiting";
  /** The release it was built on, as the box checked it. */
  base?: string;
  /** The team had a newer release, which this strut took first: it went in on that. */
  caughtUp?: true;
  /** The subscription that follows it here, and its sync when the push is in. */
  subscription: string;
  sync?: SyncOutcome;
  /** With `run`, once it is in: how it went there (`RunThere`). */
  there?: RunThere;
}

/** A release its sender asked the server to run, as the server answers:
 *  running, waiting for keys an admin there gives it, not run until an admin
 *  there says so, or why it did not start. */
export type RunThere = { status: "running" } | { status: "waiting"; secrets: string[] } | { status: "ask" } | { status: "error"; error: string };

export interface SendInput {
  peer?: string;
  package: string;
  version?: string;
  picks?: PushPicks;
  replace?: string[];
  actor?: string;
  message?: string;
  waiting?: boolean;
  run?: boolean;
  sent?(built: BuildResult): Promise<void>;
}

export interface PushSender {
  /** `replace`: the locked edits here, by name, whose push replaces a change
   *  the team made since (`PackageChange.replaces`): refused unless named.
   *  No `peer`: Commit… here, onto this box's own latest (`deps.box`), held
   *  for review with `waiting`, its `message` kept on the box's record.
   *  `run`: ask the peer to run it too. `sent`: called once the peer took it
   *  and it is followed here, before that syncs (./publish-app.ts). */
  send(input: SendInput): Promise<SendOutcome>;
  /** What Commit… here would release: the release it builds on, the version
   *  it counts to, and what changed. Undefined when this box is not the
   *  package's home: it is opened as a repo, followed from elsewhere,
   *  installed by a person, or nothing here is under its name. */
  homePlan(pkg: string): Promise<{ base?: { version?: string; digest: string }; version?: string; changes: PackageChange[]; subscription?: string } | undefined>;
  /** What is edited, new, set aside and locked here in a package. */
  changes(pkg: string): Promise<PackageChanges>;
  /** Lock an edit of a team's package here, or unlock it (`kind` when two
   *  items share the name). */
  lock(pkg: string, item: { kind?: string; name: string }, locked: boolean): Promise<PackageChanges>;
  /** What a push would send and what the box does with it, for a card. */
  plan(pkg: string, peer: string, actor?: string): Promise<{ base?: { version?: string; digest: string }; changes: PackageChange[]; reachable: boolean; membersPush?: string }>;
}

/** `1.4.0` → `1.4.1`; none for a label that is not three numbers. */
const nextPatch = (v?: string) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v ?? "");
  return m ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : undefined;
};
const keyOf = (i: { kind: string; name: string }) => `${i.kind}:${i.name}`;

/** An id for the subscription to one package: a peer's, or this server's own (`here`). */
export const subscriptionIdFor = (from: string, pkg: string, taken: ReadonlySet<string>): string => {
  let id = `${from}.${pkg.replace("/", ".")}`;
  if (peerIdProblem(id) || id.length > 64) id = `${from.slice(0, 40)}.${createHash("sha256").update(pkg).digest("hex").slice(0, 12)}`;
  while (taken.has(id)) id = `${id.slice(0, 56)}-${randomBytes(3).toString("hex")}`;
  return id;
};

export function createPushSender(deps: PushSenderDeps): PushSender {
  const installedOf = async (pkg: string) => (await deps.installed()).find((p) => p.package === pkg);

  const changes = async (pkg: string): Promise<PackageChanges> => {
    const here = await installedOf(pkg);
    const team = await deps.subscriptions.team(pkg);
    const items: PackageChange[] = [];
    for (const i of here?.items ?? []) {
      // A Concept page whose edit cannot be told counts as one, as an install counts it.
      if (!(i.kind === "concept" ? i.modified !== false : i.modified)) continue;
      items.push({ kind: i.kind, name: i.name, change: "edited", ...(team?.locked?.includes(keyOf(i)) ? { locked: true as const } : {}), ...(team?.behind?.includes(keyOf(i)) ? { replaces: true as const } : {}) });
    }
    const mine = new Set((here?.items ?? []).map(keyOf));
    const local = await deps.under(`${pkg}/`);
    for (const [kind, names] of [["workflow", local.workflows], ["step", local.steps], ["app", local.apps]] as const) {
      for (const name of names) if (!mine.has(keyOf({ kind, name }))) items.push({ kind, name, change: "new" });
    }
    for (const a of team?.setAside ?? []) {
      if (items.some((i) => keyOf(i) === keyOf(a))) continue;
      items.push({ kind: a.kind as PackageChange["kind"], name: a.name, change: "set-aside", ...(a.version ? { version: a.version } : {}), at: a.at });
    }
    return { package: pkg, ...(team ? { subscription: team.id, peer: team.peer } : {}), items };
  };

  /** The build request: the person's picks, else what the workspace holds
   *  under the prefix with the pages and types the release it came from carries. */
  const requestOf = async (pkg: string, input: { version?: string; picks?: PushPicks }, from: CachedPackage | undefined): Promise<BuildRequest> => {
    const version = input.version ?? (from ? nextPatch(from.manifest.version) : "1.0.0");
    if (!version) throw new PushRefusal("release_invalid", `${pkg} is at ${from!.manifest.version}, not a version strut can count on from: name the version`);
    const p = input.picks ?? {};
    const picked = [p.workflows, p.steps, p.concepts, p.conceptsAlone, p.apps, p.types].some((x) => x?.length);
    const here = picked ? undefined : await deps.under(`${pkg}/`);
    const named = (kind: string) => (from?.items ?? []).filter((i) => i.kind === kind).map((i) => i.name);
    return {
      package: pkg,
      version,
      ...(from?.manifest.description !== undefined ? { description: from.manifest.description } : {}),
      ...(from?.manifest.license !== undefined ? { license: from.manifest.license } : {}),
      ...(picked ? p : { workflows: here!.workflows, steps: here!.steps, apps: here!.apps, concepts: named("concept"), types: named("type") }),
      ...(p.description !== undefined ? { description: p.description } : {}),
      ...(p.license !== undefined ? { license: p.license } : {}),
      // What the release holds that a build does not write goes on with it (Decided 34).
      ...(from ? { keep: { manifest: from.manifest, dir: from.dir, files: from.files } } : {}),
    };
  };

  /** Is the build the release it came from, but for its version? */
  const unchanged = async (built: BuildResult, from: CachedPackage): Promise<boolean> => {
    if (built.files.length !== from.files.length || built.files.some((f, i) => f !== from.files[i])) return false;
    const [mine, theirs] = [built.manifest, from.manifest] as Array<Record<string, unknown>>;
    if ([...new Set([...Object.keys(mine!), ...Object.keys(theirs!)])].some((k) => k !== "version" && JSON.stringify(mine![k]) !== JSON.stringify(theirs![k]))) return false;
    for (const f of built.files) {
      if (f === MANIFEST_FILE) continue;
      const [a, b] = await Promise.all([readFile(join(built.dir, ...f.split("/"))), readFile(join(from.dir, ...f.split("/")))]);
      if (!a.equals(b)) return false;
    }
    return true;
  };

  type Answer = { error?: string; current?: string | null; state?: string; there?: RunThere };
  /** Build and send once, on `base`: to the peer, or with none onto this
   *  box's own latest. A refusal that the caller acts on (`release_behind`)
   *  comes back as an answer; any other is thrown. */
  const attempt = async (input: SendInput, base: string | undefined, from: CachedPackage | undefined) => {
    const built = await deps.build(await requestOf(input.package, input, from));
    if (from && (await unchanged(built, from))) throw new PushRefusal("release_present", `nothing changed here since ${input.package} ${from.manifest.version} (${base})`);
    const tar = await packTar(built.dir, built.files);
    if (input.peer === undefined) {
      // Commit… here: onto this box's own latest, as a push from elsewhere lands.
      try {
        const out = await deps.box!.push(tar, { ...(base ? { base } : {}), ...(input.actor ? { actor: input.actor } : {}), ...(input.message ? { message: input.message } : {}), waiting: !!input.waiting });
        return { ok: true, status: 201, body: { state: out.record.state } as Answer, built };
      } catch (err) {
        if (!(err instanceof PushRefusal) || err.code !== "release_behind") throw err;
        return { ok: false, status: 409, body: { error: err.message, current: err.current ?? null } as Answer, built };
      }
    }
    let res: Response;
    const query = new URLSearchParams({ ...(base ? { base } : {}), ...(input.run ? { run: "1" } : {}) }).toString();
    try {
      res = await deps.peers(input.actor).fetch(input.peer, `/packages/releases${query ? `?${query}` : ""}`, {
        method: "POST",
        headers: { "content-type": "application/x-tar", ...(input.message?.trim() ? { [RELEASE_MESSAGE_HEADER]: encodeURIComponent(input.message.trim()) } : {}) },
        body: new Uint8Array(tar),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith("peer_unknown:")) throw err;
      throw new PushRefusal("release_unreachable", `the peer ${input.peer}: ${message}`, undefined, 502);
    }
    const body = (await res.json().catch(() => ({}))) as Answer;
    return { ok: res.ok, status: res.status, body, built };
  };

  return {
    changes,
    async lock(pkg, item, locked) {
      const team = await deps.subscriptions.team(pkg);
      if (!team) throw new PushRefusal("lock_refused", `${pkg} is not a team's package here (one followed from a peer's ${PUSH_CHANNEL}): only its edits lock`, undefined, 409);
      const mine = (await changes(pkg)).items.filter((i) => i.name === item.name && (item.kind === undefined || i.kind === item.kind));
      const edits = mine.filter((i) => i.change === "edited");
      if (edits.length > 1) throw new PushRefusal("lock_refused", `${item.name} is ${edits.map((i) => `a ${i.kind}`).join(" and ")} here: name its kind`, undefined, 400);
      const key = edits[0] ? keyOf(edits[0]) : item.kind ? keyOf({ kind: item.kind, name: item.name }) : undefined;
      if (locked && !edits[0]) {
        const aside = mine.find((i) => i.change === "set-aside");
        throw new PushRefusal(
          "lock_refused",
          aside
            ? `${item.name}'s edit here was set aside when the team changed it: make it active again from the item's history${aside.version ? ` (version ${aside.version})` : ""}, then lock it`
            : mine[0]
              ? `${item.name} was made here and is not the team's yet: there is nothing of theirs to keep it from`
              : `${item.name} is as the team has it here: a lock keeps an edit, and there is none`,
          undefined,
          409,
        );
      }
      if (key) await deps.subscriptions.lock(team.id, key, locked);
      return changes(pkg);
    },
    async plan(pkg, peer, actor) {
      const here = await installedOf(pkg);
      const box = await deps
        .peers(actor)
        .fetch(peer, "/publisher", { signal: AbortSignal.timeout(10_000) })
        .then(async (r) => (r.ok ? ((await r.json()) as { membersPush?: string }) : undefined))
        .catch(() => undefined);
      return {
        ...(here?.digest && here.source?.ref.startsWith("subscription:") ? { base: { ...(here.version ? { version: here.version } : {}), digest: here.digest } } : {}),
        changes: (await changes(pkg)).items,
        reachable: !!box,
        ...(box ? { membersPush: box.membersPush ?? "off" } : {}),
      };
    },
    async homePlan(pkg) {
      const installed = await installedOf(pkg);
      if (installed?.door === "repo") return undefined;
      const team = installed ? await deps.subscriptions.team(pkg) : undefined;
      // Installed: kept here only when this box's own catalog runs it.
      if (installed && !(team?.here && installed.source?.ref === `subscription:${team.id}`)) return undefined;
      const local = installed ? undefined : await deps.under(`${pkg}/`);
      if (local && !local.workflows.length && !local.steps.length && !local.apps.length) return undefined;
      const base = installed?.digest ? { ...(installed.version ? { version: installed.version } : {}), digest: installed.digest } : undefined;
      const from = base ? await deps.cache.get(base.digest) : undefined;
      const version = from ? nextPatch(from.manifest.version) : base ? nextPatch(base.version) : "1.0.0";
      return { ...(base ? { base } : {}), ...(version ? { version } : {}), changes: (await changes(pkg)).items, ...(team ? { subscription: team.id } : {}) };
    },
    async send(input) {
      const pkg = input.package;
      // No peer: Commit… here, onto this box's own latest.
      const home = input.peer === undefined;
      if (home && !deps.box) throw new PushRefusal("release_refused", "this strut server keeps no catalog of its own: nothing commits here");
      /** Where the team's latest is, in a refusal. */
      const there = home ? "this strut server's latest" : input.peer!;
      const subs = await deps.subscriptions.list();
      let installed = await installedOf(pkg);
      if (installed?.door === "repo") throw new PushRefusal("release_refused", `${pkg} is opened here as a git repository: it goes out by a commit, not a push`);
      const holder = installed?.source?.ref.startsWith("subscription:") ? installed.source.ref.slice("subscription:".length) : undefined;
      const holding = holder ? subs.find((s) => s.id === holder) : undefined;
      if (holder && (home ? !holding?.here : holding?.peer !== input.peer)) {
        const from = holding?.peer ? `the peer ${holding.peer}` : holding?.here ? "this strut server's own catalog" : (holding?.url ?? holding?.ref ?? holder);
        throw new PushRefusal("release_refused", `${pkg} is followed here from ${from}, ${home ? "not kept here" : `not the peer ${input.peer}`}: a change goes where it comes from`);
      }
      if (home && installed && !holder) {
        throw new PushRefusal("release_refused", `${pkg} is installed here${installed.source ? ` from ${installed.source.ref}` : ""}: this server's copy is its own until it is moved to a repo (package/move-to-repo)`);
      }
      // The subscription that brought it, else one that would: this box's own, or one to the peer of the package or of all of `main`.
      const sub =
        holding ??
        (home
          ? subs.find((s) => s.here && s.package === pkg)
          : (subs.find((s) => s.peer === input.peer && s.package === pkg) ?? subs.find((s) => s.peer === input.peer && s.package === undefined && s.channel === PUSH_CHANNEL)));
      if (sub && sub.channel !== PUSH_CHANNEL) {
        throw new PushRefusal("release_refused", `this strut server follows ${pkg} on ${sub.channel ?? "each newest release"}, and a push goes to ${PUSH_CHANNEL}: follow ${PUSH_CHANNEL} (PUT /packages/subscriptions/${sub.id} { peer, channel: "${PUSH_CHANNEL}", package }) to push`);
      }
      const replace = new Set(input.replace ?? []);
      let caughtUp = false;
      for (let round = 0; ; round++) {
        // The team's latest first, by the sync the poll runs: it sets aside
        // an edit here that the newer release changed (`InstallOptions.team`).
        if (sub) {
          const pulled = await deps.subscriptions.sync(sub.id);
          if (pulled.status === "error" && pulled.error?.startsWith("peer_unknown:")) throw new Error(pulled.error);
          // Another package of the same subscription held back says nothing of this one.
          const held = pulled.held?.find((h) => (h.for ?? h.package) === pkg);
          if (pulled.status === "error" || pulled.status === "waiting" || held) {
            const why =
              pulled.error ??
              (pulled.waiting ? `it waits for ${pulled.waiting.secrets.join(", ")} to be set` : `${held!.package} is already here from somewhere else`);
            throw new PushRefusal("release_unreachable", `taking ${home ? "this strut server's" : `${input.peer}'s`} latest of ${pkg} first failed: ${why}`, undefined, 502);
          }
          const report = pulled.result?.packages.find((p) => p.package === pkg);
          const aside = (report?.items ?? []).filter((i) => i.setAside).map((i) => i.name);
          if (aside.length) {
            throw new PushRefusal(
              "release_conflict",
              `${aside.join(", ")} changed on ${there} too: the team's is active here now, and your edit is set aside in the item's history. Pick it back from there, or bring your change onto theirs, and ${home ? "commit" : "push"} again`,
              report!.digest,
              409,
            );
          }
          if (report?.status === "updated") caughtUp = true;
          installed = await installedOf(pkg);
        }
        const base = sub && installed?.digest && installed.source?.ref === `subscription:${sub.id}` ? installed.digest : undefined;
        const from = base ? await deps.cache.get(base) : undefined;
        // A locked edit the team changed under: its push replaces theirs, so it is named.
        const over = (await changes(pkg)).items.filter((i) => i.replaces && !replace.has(i.name)).map((i) => i.name);
        if (over.length) {
          throw new PushRefusal(
            "release_conflict",
            `${over.join(", ")} changed on ${there} since your edit, which is locked here: a push replaces the team's change. Name ${over.length === 1 ? "it" : "them"} in replace to send yours over theirs, or unlock ${over.length === 1 ? "it" : "them"} and take the team's version from the item's history`,
            base ?? null,
            409,
          );
        }
        const { ok, status, body, built } = await attempt(input, base, from);
        if (status === 409 && body.error?.startsWith("release_behind:")) {
          // The team moved between the sync and the send: once more.
          if (sub && round === 0) continue;
          if (!sub) {
            throw new PushRefusal(
              "release_behind",
              home
                ? `this strut server's latest holds ${pkg} already, and it runs none of it: an admin says yes to run it here (PUT /packages/subscriptions/:id { here: true, package: "${pkg}" }), and the change is made on that`
                : `${input.peer} holds ${pkg} already, and this strut server follows none of it: follow it ({ peer: "${input.peer}", channel: "${PUSH_CHANNEL}", package: "${pkg}" }), take theirs, and push again`,
              body.current ?? null,
              409,
            );
          }
        }
        if (!ok) {
          const code = /^([a-z_]+):/.exec(body.error ?? "")?.[1] ?? "release_refused";
          throw new PushRefusal(code, (body.error ?? `the peer ${input.peer} answered ${status}`).replace(/^[a-z_]+: /, ""), body.current, status);
        }
        const state = body.state === "waiting" ? "waiting" : "main";
        const id = sub?.id ?? subscriptionIdFor(home ? "here" : input.peer!, pkg, new Set(subs.map((s) => s.id)));
        await deps.subscriptions.markPushed(id, built.digest);
        // Followed before anything here changes for it (`sent`), so what goes
        // wrong in between leaves an app that still knows its server.
        await deps.subscriptions.hold(id, async () => {
          if (!sub) {
            await deps.subscriptions.set(
              home
                ? { id, here: true, package: pkg, ...(input.actor ? { actor: input.actor } : {}) }
                : { id, peer: input.peer!, channel: PUSH_CHANNEL, package: pkg, ...(input.actor ? { actor: input.actor } : {}) },
            );
          }
          await input.sent?.(built);
        });
        const sync = state === "main" ? await deps.subscriptions.sync(id) : undefined;
        return {
          package: pkg,
          version: built.version,
          digest: built.digest,
          state,
          ...(base ? { base } : {}),
          ...(caughtUp || round ? { caughtUp: true as const } : {}),
          subscription: id,
          ...(sync ? { sync } : {}),
          ...(body.there ? { there: body.there } : {}),
        };
      }
    },
  };
}
