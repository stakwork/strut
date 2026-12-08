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
 *
 * The SENDING side (`createPushSender`, §2.6 and §3) is the person's own
 * strut: `POST /packages/push { peer, package, version?, …picks }` builds
 * the package as this workspace has it (the picks default to everything
 * under its prefix, and the Concept pages and types the release it came
 * from carries), and sends its tar through the peer, as the request's
 * person reaches it, naming as `base` the release the subscription to that
 * peer installed. In: the subscription that follows the package (made,
 * `{ peer, channel: "main", package }`, when none does) notes the digest,
 * and the sync that applies it stamps the person's forks that are its
 * content (`converge`, ./install.ts). Behind: the subscription syncs, and
 * each item edited here is compared between the release it was built on
 * and the one `main` holds now — none changed on both sides, it builds and
 * pushes once more on the new base; else `release_conflict` names them.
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

// ── the sending side: the person's own strut ─────────────────────────────

/** The picks a push takes, as `POST /packages/build` does; the version and
 *  the rest default from the release it came from. */
export type PushPicks = Omit<BuildRequest, "package" | "version">;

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
}

export interface SendOutcome {
  package: string;
  version: string;
  digest: string;
  /** `main`: it is on the team's latest; `waiting`: for an admin's review. */
  state: "main" | "waiting";
  /** The release it was built on, as the box checked it. */
  base?: string;
  /** It was behind, and went in on the newer base with nothing overlapping. */
  retried?: true;
  /** The subscription that follows it here, and its sync when the push is in. */
  subscription: string;
  sync?: SyncOutcome;
}

export interface PushSender {
  send(input: { peer: string; package: string; version?: string; picks?: PushPicks; actor?: string }): Promise<SendOutcome>;
}

/** A manifest's keys a build here writes: any other a release carries is
 *  kept in its own `strut.yaml` (a git repo's), and a push would drop it. */
const BUILT_KEYS = new Set(["package", "version", "description", "license", "requires"]);
/** `1.4.0` → `1.4.1`; none for a label that is not three numbers. */
const nextPatch = (v?: string) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v ?? "");
  return m ? `${m[1]}.${m[2]}.${Number(m[3]) + 1}` : undefined;
};

export function createPushSender(deps: PushSenderDeps): PushSender {
  /** An item's bytes in a cached package (an app's: every file under it); none when it does not hold it. */
  const itemText = async (info: CachedPackage | undefined, kind: string, name: string): Promise<string | undefined> => {
    const item = info?.items.find((i) => i.kind === kind && i.name === name);
    if (!info || !item) return undefined;
    const files = kind === "app" ? info.files.filter((f) => f.startsWith(`${item.path.replace(/\/$/, "")}/`)).sort() : [item.path];
    const parts = await Promise.all(files.map(async (f) => `${f}\0${(await readFile(join(info.dir, ...f.split("/")))).toString("base64")}`));
    return parts.join("\n");
  };

  /** The build request: the person's picks, else what the workspace holds
   *  under the prefix with the pages and types the release it came from carries. */
  const requestOf = async (pkg: string, input: { version?: string; picks?: PushPicks }, from: CachedPackage | undefined, as?: string): Promise<BuildRequest> => {
    const version = as ?? input.version ?? nextPatch(from?.manifest.version);
    if (!version) {
      throw new PushRefusal("release_invalid", from ? `${pkg} is at ${from.manifest.version}, not a version strut can count on from: name the version` : `a first push of ${pkg} names its version (1.0.0)`);
    }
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
    };
  };

  /** Build and send once, on `base`. */
  const attempt = async (input: { peer: string; package: string; version?: string; picks?: PushPicks; actor?: string }, base: string | undefined, from: CachedPackage | undefined) => {
    // With no version named, the build at the base's own version tells
    // whether anything changed: a counted-on version alone is no change.
    if (base && from && input.version === undefined && (await deps.build(await requestOf(input.package, input, from, from.manifest.version))).digest === base) {
      throw new PushRefusal("release_present", `nothing changed here since ${input.package} ${from.manifest.version} (${base})`);
    }
    const built = await deps.build(await requestOf(input.package, input, from));
    // A key a git repo's `strut.yaml` holds and a build here does not write.
    const dropped = Object.keys(from?.manifest ?? {}).filter((k) => !BUILT_KEYS.has(k) && JSON.stringify((from!.manifest as Record<string, unknown>)[k]) !== JSON.stringify((built.manifest as Record<string, unknown>)[k]));
    if (dropped.length) {
      throw new PushRefusal("release_refused", `${input.package}'s strut.yaml sets ${dropped.join(", ")}, which a build here does not write: it is kept in a git repository, and changed there`);
    }
    if (built.digest === base) throw new PushRefusal("release_present", `nothing changed here since ${input.package} ${from?.manifest.version ?? ""} (${base})`.replace("  ", " "));
    const tar = await packTar(built.dir, built.files);
    let res: Response;
    try {
      res = await deps.peers(input.actor).fetch(input.peer, `/packages/releases${base ? `?base=${encodeURIComponent(base)}` : ""}`, {
        method: "POST",
        headers: { "content-type": "application/x-tar" },
        body: new Uint8Array(tar),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith("peer_unknown:")) throw err;
      throw new PushRefusal("release_unreachable", `the peer ${input.peer}: ${message}`, undefined, 502);
    }
    const body = (await res.json().catch(() => ({}))) as { error?: string; current?: string | null; state?: string; digest?: string; version?: string };
    return { res, body, built };
  };

  /** What was edited here since `from` that `main` changed too. */
  const overlap = async (pkg: string, from: CachedPackage | undefined, now: CachedPackage): Promise<string[]> => {
    const here = (await deps.installed()).find((p) => p.package === pkg);
    const mine = new Set((here?.items ?? []).map((i) => `${i.kind}:${i.name}`));
    const edited = (here?.items ?? []).filter((i) => i.modified).map((i) => ({ kind: i.kind as string, name: i.name }));
    const local = await deps.under(`${pkg}/`);
    for (const [kind, names] of [["workflow", local.workflows], ["step", local.steps], ["app", local.apps]] as const) {
      for (const name of names) if (!mine.has(`${kind}:${name}`)) edited.push({ kind, name });
    }
    const out: string[] = [];
    for (const i of edited) if ((await itemText(from, i.kind, i.name)) !== (await itemText(now, i.kind, i.name))) out.push(i.name);
    return out;
  };

  /** A subscription id for a package followed from a peer. */
  const idFor = (peer: string, pkg: string, taken: Set<string>) => {
    let id = `${peer}.${pkg.replace("/", ".")}`;
    if (peerIdProblem(id) || id.length > 64) id = `${peer.slice(0, 40)}.${createHash("sha256").update(pkg).digest("hex").slice(0, 12)}`;
    while (taken.has(id)) id = `${id.slice(0, 56)}-${randomBytes(3).toString("hex")}`;
    return id;
  };

  return {
    async send(input) {
      const pkg = input.package;
      const subs = await deps.subscriptions.list();
      const installed = (await deps.installed()).find((p) => p.package === pkg);
      if (installed?.door === "repo") throw new PushRefusal("release_refused", `${pkg} is opened here as a git repository: it goes out by a commit, not a push`);
      const holder = installed?.source?.ref.startsWith("subscription:") ? installed.source.ref.slice("subscription:".length) : undefined;
      const holding = holder ? subs.find((s) => s.id === holder) : undefined;
      if (holder && holding?.peer !== input.peer) {
        throw new PushRefusal("release_refused", `${pkg} is followed here from ${holding?.peer ? `the peer ${holding.peer}` : (holding?.url ?? holding?.ref ?? holder)}, not the peer ${input.peer}: it is pushed where it comes from`);
      }
      const sub = holding ?? subs.find((s) => s.peer === input.peer && s.package === pkg);
      if (sub && sub.channel !== PUSH_CHANNEL) {
        throw new PushRefusal("release_refused", `this strut server follows ${pkg} on ${sub.channel ?? "each newest release"}, and a push goes to ${PUSH_CHANNEL}: follow ${PUSH_CHANNEL} (PUT /packages/subscriptions/${sub.id} { peer, channel: "${PUSH_CHANNEL}", package }) to push`);
      }
      let base = holding && installed?.digest ? installed.digest : undefined;
      let from = base ? await deps.cache.get(base) : undefined;
      let { res, body, built } = await attempt(input, base, from);
      let retried = false;
      if (res.status === 409 && body.error?.startsWith("release_behind:")) {
        const current = body.current ?? undefined;
        if (!sub || !current) {
          throw new PushRefusal("release_behind", `${input.peer} holds ${pkg} already, and this strut server follows none of it: follow it ({ peer: "${input.peer}", channel: "${PUSH_CHANNEL}", package: "${pkg}" }), take theirs, and push again`, body.current ?? null, 409);
        }
        const pulled = await deps.subscriptions.sync(sub.id);
        const now = await deps.cache.get(current);
        if (pulled.status === "error" || !now) throw new PushRefusal("release_behind", `${PUSH_CHANNEL} moved to ${current}, and taking it failed: ${pulled.error ?? "it is not in the cache"}`, current, 409);
        const both = await overlap(pkg, from, now);
        if (both.length) {
          throw new PushRefusal("release_conflict", `${both.join(", ")} changed on ${input.peer} too since you took ${pkg}: take theirs, or bring your edit onto it, and push again`, current, 409);
        }
        base = current;
        from = now;
        ({ res, body, built } = await attempt(input, base, from));
        retried = true;
      }
      if (!res.ok) {
        const code = /^([a-z_]+):/.exec(body.error ?? "")?.[1] ?? "release_refused";
        throw new PushRefusal(code, (body.error ?? `the peer ${input.peer} answered ${res.status}`).replace(/^[a-z_]+: /, ""), body.current, res.status);
      }
      const state = body.state === "waiting" ? "waiting" : "main";
      let id = sub?.id;
      if (!id) {
        id = idFor(input.peer, pkg, new Set(subs.map((s) => s.id)));
        await deps.subscriptions.set({ id, peer: input.peer, channel: PUSH_CHANNEL, package: pkg, ...(input.actor ? { actor: input.actor } : {}) });
      }
      await deps.subscriptions.markPushed(id, built.digest);
      const sync = state === "main" ? await deps.subscriptions.sync(id) : undefined;
      return {
        package: pkg,
        version: built.version,
        digest: built.digest,
        state,
        ...(base ? { base } : {}),
        ...(retried ? { retried: true as const } : {}),
        subscription: id,
        ...(sync ? { sync } : {}),
      };
    },
  };
}
