/**
 * The KEPT store (plans/store-keeps-the-file.md, item 1): an index that
 * KEEPS what a publisher sends it — the publisher's sealed public catalog
 * and each release's plain tar — and serves both at an address of the shape
 * an install already reads, so a publisher no one can reach (a desktop)
 * puts a package on the store and switches off.
 *
 * Trust does not move. The publisher seals the catalog with its own public
 * key and the store keeps it byte for byte: an install reads it against the
 * row's key and checks every archive against the release's digest, as from
 * any host. A send is proven by that seal, never an account: only the key's
 * holder makes a newer catalog (`seq`, ./card.ts `readCard`), and a tar is
 * taken only when its sha256 is the one a release of that catalog names —
 * or, for a release from before `tar`, when it unpacks to the release's
 * digest — so a send can only ever be the right bytes. The store keeps a
 * file and can never change one.
 *
 * A KEPT ROW is an index row whose `urls` name the store's copy for its own
 * key (`keptCatalogUrl`); the requests desk writes one for a listing request
 * with `keep: true` (./index-requests.ts). A send is taken only for a key
 * that holds one, and only the packages under its kept rows' prefixes are
 * kept. Its copy is served at
 *
 *   GET <index>/index/kept/<key>/packages/catalog?public=1
 *   GET <index>/index/kept/<key>/packages/<publisher>/<name>/archive?digest=…&public=1[&format=tar]
 *
 * — the path ends in `/packages/catalog`, so ./pk.ts `releaseUrls` builds
 * the second from the first and an install from before the store needs no
 * change; a subscription with the base `<index>/index/kept/<key>` reads them
 * as it reads a strut's.
 *
 * Per key, under `<indexDir>/kept/<key>/`:
 * - `current.json`: the catalog served, every file it keeps held;
 * - `next.json`: the newest catalog accepted while files it keeps are still
 *   to come. It becomes current with the last of them, so a send cut short
 *   (a laptop shut) never leaves a broken package: the one before is served;
 * - `tars/<digest hex>.tar`: each kept release's plain tar, by its digest.
 *
 * KEPT, for each package: the newest `releases` by the catalog's order, and
 * every release a channel of the catalog points at (the public catalog has
 * only public channels), so a roll back never points at a dropped file.
 * Every other tar is deleted once no catalog here keeps it; its archive
 * answers `410 kept_dropped`, naming the releases still kept. Its entry
 * stays in the publisher's signed catalog: the store never edits one.
 *
 * LIMITS (each a setting of the index, each refusal naming its limit,
 * `413 kept_over_limit`): the tars one key keeps, the plain tar of one
 * release, and a floor of free disk below which the store takes nothing new.
 *
 * TAKEN DOWN (item 2, ./index-takedowns.ts): what the owner took down is not
 * kept — its files answer `410 kept_taken_down` with the reason, at once,
 * and a publisher taken down sends nothing (`410 kept_taken_down`) — but its
 * files stay on disk until the takedown's days pass (`remove`), so a
 * restore finds them. An archive is revalidated on every read (`no-cache`,
 * its ETag the digest) and an answer that is not a file is never cached
 * (`no-store`), so a takedown and a restore hold behind a cache too.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { isGzip, unpackArchive } from "./archive.js";
import { Z32_KEY, cardDigest, readCard, type Catalog, type CatalogRelease, type IndexRow } from "./card.js";
import { PACKAGE_DIGEST, PACKAGE_NAME, readPackage } from "./format.js";
import { takedownWords, type Takedown, type TakedownOf, type TakedownTarget } from "./index-takedowns.js";

const GB = 1024 ** 3;
const MB = 1024 ** 2;

export interface KeepLimits {
  /** Bytes of plain tar one key keeps, all its packages together (`STRUT_INDEX_KEEP_GB`). */
  bytes: number;
  /** Bytes of one release's plain tar (`STRUT_INDEX_KEEP_PACKAGE_MB`). */
  releaseBytes: number;
  /** The newest releases of each package kept (`STRUT_INDEX_KEEP_RELEASES`). */
  releases: number;
  /** Free bytes on the store's disk below which it takes nothing new (`STRUT_INDEX_KEEP_FLOOR_GB`). */
  floorBytes: number;
}

/** The owner's rulings (q1, q2) and the plan's (3 releases, a floor). */
export const KEEP_DEFAULTS: KeepLimits = { bytes: 5 * GB, releaseBytes: 96 * MB, releases: 3, floorBytes: 2 * GB };
/** The largest catalog the store takes, as a reader reads one (./pk.ts). */
export const KEPT_CATALOG_MAX_BYTES = 4 * MB;
/** Each send door's budget per address a minute. */
export const KEPT_SENDS_PER_MINUTE = 60;

/** The limits a deployment sets, in GB and MB (decimals allowed), read
 *  from its environment: a value that is not a number throws, as the
 *  index's other settings do at boot. */
export function keepLimitsFromEnv(env: Record<string, string | undefined>): Partial<KeepLimits> {
  const read = (name: string, scale: number, opts: { whole?: boolean; zero?: boolean } = {}): number | undefined => {
    const raw = env[name]?.trim();
    if (!raw) return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || (n === 0 && !opts.zero) || (opts.whole && !Number.isInteger(n))) {
      throw new Error(`${name} is a ${opts.whole ? "whole " : ""}number ${opts.zero ? "of 0 or more" : "above 0"}, not ${JSON.stringify(raw)}`);
    }
    return Math.floor(n * scale);
  };
  const bytes = read("STRUT_INDEX_KEEP_GB", GB);
  const releaseBytes = read("STRUT_INDEX_KEEP_PACKAGE_MB", MB);
  const releases = read("STRUT_INDEX_KEEP_RELEASES", 1, { whole: true });
  const floorBytes = read("STRUT_INDEX_KEEP_FLOOR_GB", GB, { zero: true });
  return {
    ...(bytes !== undefined ? { bytes } : {}),
    ...(releaseBytes !== undefined ? { releaseBytes } : {}),
    ...(releases !== undefined ? { releases } : {}),
    ...(floorBytes !== undefined ? { floorBytes } : {}),
  };
}

// ── the address ───────────────────────────────────────────────────────────

const KEPT_PATH = /\/index\/kept\/([ybndrfg8ejkmcpqxot1uwisza345h769]{52})\/packages\/(?:catalog|([^/]+)\/([^/]+)\/archive)$/;

/** Where the store serves a key's kept catalog, under the index's base. */
export function keptCatalogUrl(base: string, key: string): string {
  return `${base.replace(/\/+$/, "")}/index/kept/${key}/packages/catalog?public=1`;
}

/** The kept catalog URLs for a key: beside each of the index's own catalog
 *  URLs (`STRUT_INDEX_URLS`, `…/index/catalog`), else under `base` — where
 *  this index is reached. */
export function keptUrlsFor(indexUrls: readonly string[], key: string, base?: string): string[] {
  const bases = indexUrls.flatMap((u) => {
    try {
      const url = new URL(u);
      return url.pathname.endsWith("/index/catalog") ? [`${url.origin}${url.pathname.slice(0, -"/index/catalog".length)}`] : [];
    } catch {
      return [];
    }
  });
  return (bases.length ? bases : base ? [base] : []).map((b) => keptCatalogUrl(b, key));
}

/** The key a kept catalog URL is for, or nothing. */
export function keptKeyOf(url: string): string | undefined {
  try {
    const m = KEPT_PATH.exec(new URL(url).pathname);
    return m && m[2] === undefined ? m[1] : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a row is kept: its `urls` name a kept copy of its own key's catalog. */
export function isKeptRow(row: IndexRow): boolean {
  return row.urls.some((u) => keptKeyOf(u) === row.key);
}

// ── the store ─────────────────────────────────────────────────────────────

export interface KeptStoreDeps {
  /** `<indexDir>/kept`. */
  dir: string;
  limits: KeepLimits;
  /** The prefixes of the key's kept rows: none, and the key keeps nothing here. */
  prefixesOf(key: string): Promise<string[]>;
  /** The catalog served for a key changed: the index reads it (its crawl). */
  onCurrent?(key: string): void;
  /** Free bytes on the store's disk (tests); default `statfs`. */
  freeBytes?(dir: string): Promise<number>;
  /** What the owner took down (./index-takedowns.ts). */
  takenDown?(): Promise<TakedownOf>;
}

/** `POST …/catalog`'s answer: the seq of the catalog served (null before the
 *  first is whole) and the tars still to send. */
export interface KeptCatalogAnswer {
  current: number | null;
  need: string[];
}

/** `PUT …/tars/:sha256`'s answer: the newest catalog's tars held, and still to send. */
export interface KeptTarAnswer {
  have: string[];
  need: string[];
}

/** What a kept archive read finds. */
export type KeptArchive = { status: "held"; tar: Buffer } | { status: "dropped"; kept: string[] } | { status: "none" };

export interface KeptStore {
  /** A publisher's sealed public catalog: accepted as the key's newest, and
   *  served once every file it keeps is here. */
  putCatalog(key: string, bytes: Buffer): Promise<KeptCatalogAnswer>;
  /** One release's plain tar, by its sha256: taken only when a kept release
   *  of the newest catalog names it (or unpacks to its digest). */
  putTar(key: string, sha256: string, bytes: Buffer): Promise<KeptTarAnswer>;
  /** The kept catalog or archive as an HTTP answer (the open routes). */
  respond(req: { key: string; archive?: { package: string; digest: string; format?: string }; ifNoneMatch?: string }): Promise<Response>;
  /** A kept URL of a key kept here, answered from the store (the index's
   *  own crawl reads its copy this way); undefined for any other URL. */
  local(url: string): Promise<Response | undefined>;
  /** Delete the files a takedown covers: the key's whole store, a package's
   *  tars, or one release's (./index-takedowns.ts `sweep`). */
  remove(target: TakedownTarget): Promise<void>;
  /** The bytes of the tars kept here for a key, on disk; undefined when the store keeps nothing for it. */
  usage(key: string): Promise<number | undefined>;
  /** Wait for the sends under way, and take none after (`kept_closed`):
   *  nothing is written under the store's folder once it returns. */
  close(): Promise<void>;
}

/** A send door's error code → its HTTP status. */
export const KEPT_ERROR_STATUS: Record<string, 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 503> = {
  kept_invalid: 400,
  catalog_invalid: 400,
  catalog_noncanonical: 400,
  catalog_version: 400,
  catalog_key: 401,
  catalog_seal: 401,
  kept_not_listed: 403,
  kept_not_asked: 404,
  kept_mismatch: 409,
  catalog_rollback: 409,
  catalog_conflict: 409,
  kept_over_limit: 413,
  kept_taken_down: 410,
  kept_busy: 429,
  kept_closed: 503,
};

interface Held {
  bytes: Buffer;
  card: Catalog;
  digest: string;
}

interface KeptRelease {
  package: string;
  release: CatalogRelease;
}

/** How a kept release's tar is named in `need` and `have`: the sha256 its
 *  release's `tar` names, or the release's digest for one from before it. */
export const tarIdOf = (release: CatalogRelease): string => (release.tar ? `sha256:${release.tar.sha256}` : release.digest);

/** A Buffer as a response body, not copied. */
const bodyOf = (b: Buffer): Uint8Array<ArrayBuffer> => new Uint8Array(b.buffer as ArrayBuffer, b.byteOffset, b.byteLength);

const words = (n: number): string => (n >= GB ? `${+(n / GB).toFixed(2)} GB` : `${+(n / MB).toFixed(2)} MB`);

export function createKeptStore(deps: KeptStoreDeps): KeptStore {
  const { limits } = deps;
  const keyDir = (key: string) => join(deps.dir, key);
  const fileOf = (key: string, which: "current" | "next") => join(keyDir(key), `${which}.json`);
  const tarsDir = (key: string) => join(keyDir(key), "tars");
  const tarFile = (key: string, digest: string) => join(tarsDir(key), `${digest.slice("sha256:".length)}.tar`);

  // One change at a time per key; none once the store is closed.
  const chains = new Map<string, Promise<unknown>>();
  let closed = false;
  const serial = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new Error("kept_closed: this store is closing — send it again once it is back"));
    const next = (chains.get(key) ?? Promise.resolve()).then(fn);
    const settled = next.catch(() => undefined);
    chains.set(key, settled);
    void settled.then(() => {
      if (chains.get(key) === settled) chains.delete(key);
    });
    return next;
  };

  const writeAtomic = async (file: string, bytes: Buffer) => {
    await mkdir(join(file, ".."), { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString("hex")}`;
    await writeFile(tmp, bytes);
    await rename(tmp, file);
  };
  const readHeld = async (key: string, which: "current" | "next"): Promise<Held | undefined> => {
    let bytes: Buffer;
    try {
      bytes = await readFile(fileOf(key, which));
    } catch (err: any) {
      if (err?.code === "ENOENT") return undefined;
      throw err;
    }
    return { bytes, card: JSON.parse(bytes.toString("utf8")) as Catalog, digest: cardDigest(bytes) };
  };
  const heldTars = async (key: string): Promise<Set<string>> => {
    try {
      return new Set((await readdir(tarsDir(key))).filter((f) => /^[0-9a-f]{64}\.tar$/.test(f)).map((f) => `sha256:${f.slice(0, -".tar".length)}`));
    } catch (err: any) {
      if (err?.code === "ENOENT") return new Set();
      throw err;
    }
  };

  /** The takedowns now (none without the dep). */
  const downNow = async (): Promise<TakedownOf> => (await deps.takenDown?.()) ?? (() => undefined);
  /** Its 410: what was taken down, and why. */
  const gone = (t: Takedown) => json(410, { error: `kept_taken_down: ${takedownWords(t)} was taken down here: ${t.reason}`, reason: t.reason });
  /** A publisher taken down sends nothing. */
  const sending = async (key: string) => {
    const t = (await downNow())(key);
    if (t) throw new Error(`kept_taken_down: ${takedownWords(t)} was taken down here: ${t.reason}`);
  };

  /** What a catalog keeps, package by package in name order: never a release
   *  taken down (`down`), which still holds its place among the newest. */
  const keptOf = (card: Catalog, prefixes: string[], down?: (pkg: string, digest: string) => unknown): KeptRelease[] => {
    const out: KeptRelease[] = [];
    for (const pkg of Object.keys(card.packages).sort()) {
      if (!prefixes.some((p) => pkg.startsWith(`${p}/`))) continue;
      const pinned = new Set(Object.values(card.channels ?? {}).map((held) => held[pkg]).filter((d): d is string => !!d));
      const seen = new Set<string>();
      card.packages[pkg]!.releases.forEach((release, i) => {
        if ((i < limits.releases || pinned.has(release.digest)) && !seen.has(release.digest) && !down?.(pkg, release.digest)) {
          seen.add(release.digest);
          out.push({ package: pkg, release });
        }
      });
    }
    return out;
  };

  const listed = async (key: string): Promise<string[]> => {
    if (!Z32_KEY.test(key)) throw new Error(`kept_invalid: ${JSON.stringify(key)} is not a publisher key in z-base-32`);
    const prefixes = await deps.prefixesOf(key);
    if (!prefixes.length) throw new Error(`kept_not_listed: no name is kept here for ${key} — a listing request with keep: true lists one first (POST /index/requests)`);
    return prefixes;
  };

  /** Refused when the disk is below the floor, with `incoming` bytes on the way. */
  const floor = async (incoming: number) => {
    await mkdir(deps.dir, { recursive: true });
    const free = deps.freeBytes ? await deps.freeBytes(deps.dir) : await statfs(deps.dir).then((s) => Number(s.bavail) * Number(s.bsize));
    if (free - incoming < limits.floorBytes) {
      throw new Error(`kept_over_limit: this store's disk has ${words(free)} free, and it takes nothing new below ${words(limits.floorBytes)} (STRUT_INDEX_KEEP_FLOOR_GB)`);
    }
  };

  /**
   * The key's state made whole: the newest catalog becomes current once it
   * holds every tar it keeps, and every tar neither catalog keeps is
   * deleted. The answer: the seq served, and the newest's tars held and
   * still to come.
   */
  const settle = async (key: string, prefixes: string[]): Promise<KeptCatalogAnswer & KeptTarAnswer> => {
    const before = await readHeld(key, "current");
    let current = before;
    const next = await readHeld(key, "next");
    const held = await heldTars(key);
    const newest = next ?? current;
    const of = await downNow();
    const down = (pkg: string, digest: string) => of(key, pkg, digest);
    const kept = newest ? keptOf(newest.card, prefixes, down) : [];
    const need = kept.filter((k) => !held.has(k.release.digest));
    if (next && !need.length) {
      await rename(fileOf(key, "next"), fileOf(key, "current"));
      current = next;
      deps.onCurrent?.(key);
    }
    const keep = new Set([...kept, ...(current && current !== newest ? keptOf(current.card, prefixes, down) : [])].map((k) => k.release.digest));
    // A file taken down stays until its days pass (`remove`), so a restore finds it.
    for (const c of [before, next]) {
      for (const [pkg, entry] of Object.entries(c?.card.packages ?? {})) {
        for (const r of entry.releases) if (down(pkg, r.digest) && !down(pkg, r.digest)!.deletedAt) keep.add(r.digest);
      }
    }
    for (const digest of held) if (!keep.has(digest)) await rm(tarFile(key, digest), { force: true });
    return {
      current: current?.card.seq ?? null,
      need: need.map((k) => tarIdOf(k.release)),
      have: kept.filter((k) => held.has(k.release.digest)).map((k) => tarIdOf(k.release)),
    };
  };

  /** The digest a package's plain tar unpacks to, for a release that names no tar. */
  const treeDigest = async (tar: Buffer): Promise<string | undefined> => {
    const scratch = join(deps.dir, ".scratch", randomBytes(8).toString("hex"));
    await mkdir(scratch, { recursive: true });
    try {
      await unpackArchive(tar, scratch);
      return (await readPackage(scratch)).digest;
    } catch {
      return undefined;
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  };

  const archive = async (key: string, pkg: string, digest: string, prefixes: string[]): Promise<KeptArchive> => {
    const current = await readHeld(key, "current");
    if (!current?.card.packages[pkg]?.releases.some((r) => r.digest === digest)) return { status: "none" };
    if (!prefixes.some((p) => pkg.startsWith(`${p}/`))) return { status: "none" };
    const of = await downNow();
    const kept = keptOf(current.card, prefixes, (p, d) => of(key, p, d)).filter((k) => k.package === pkg).map((k) => k.release.digest);
    if (kept.includes(digest)) {
      try {
        return { status: "held", tar: await readFile(tarFile(key, digest)) };
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw err;
      }
    }
    return { status: "dropped", kept };
  };

  // An answer that is not the file (a 404, a 410) is never cached: a restore or a send changes it at once.
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  const matches = (ifNoneMatch: string | undefined, etag: string) => !!ifNoneMatch && ifNoneMatch.split(",").some((t) => t.trim() === "*" || t.trim().replace(/^W\//, "") === etag);

  const store: KeptStore = {
    async putCatalog(key, bytes) {
      const prefixes = await listed(key);
      await sending(key);
      if (bytes.length > KEPT_CATALOG_MAX_BYTES) throw new Error(`kept_over_limit: a catalog is at most ${words(KEPT_CATALOG_MAX_BYTES)}`);
      return serial(key, async () => {
        const current = await readHeld(key, "current");
        const next = await readHeld(key, "next");
        const newest = next ?? current;
        // The checks every reader makes: one byte form, this key's seal, a seq after the newest here.
        const { digest } = readCard(bytes, { key, ...(newest ? { last: { seq: newest.card.seq, digest: newest.digest } } : {}) });
        if (digest !== newest?.digest) {
          await floor(bytes.length);
          await writeAtomic(fileOf(key, "next"), bytes);
        }
        const { current: seq, need } = await settle(key, prefixes);
        return { current: seq, need };
      });
    },

    async putTar(key, sha256, bytes) {
      const prefixes = await listed(key);
      if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`kept_invalid: ${JSON.stringify(sha256)} is not a sha256 (64 hex)`);
      if (bytes.length > limits.releaseBytes) throw new Error(`kept_over_limit: a release's plain tar is at most ${words(limits.releaseBytes)} here (STRUT_INDEX_KEEP_PACKAGE_MB), and this one is ${words(bytes.length)}`);
      const got = createHash("sha256").update(bytes).digest("hex");
      if (got !== sha256) throw new Error(`kept_mismatch: these bytes are sha256 ${got}, not the ${sha256} they were sent as`);
      await sending(key);
      return serial(key, async () => {
        const newest = (await readHeld(key, "next")) ?? (await readHeld(key, "current"));
        if (!newest) throw new Error("kept_not_asked: no catalog has been sent for this key yet — send it first (POST …/catalog)");
        const of = await downNow();
        const kept = keptOf(newest.card, prefixes, (p, d) => of(key, p, d));
        const held = await heldTars(key);
        let matched = kept.filter((k) => k.release.tar?.sha256 === sha256);
        if (!matched.length) {
          // A release from before `tar` names none: taken when it unpacks to the release's digest.
          const untarred = kept.filter((k) => !k.release.tar && !held.has(k.release.digest));
          if (!untarred.length) throw new Error(`kept_not_asked: no release the catalog at seq ${newest.card.seq} keeps names the tar sha256:${sha256}`);
          if (isGzip(bytes)) throw new Error("kept_mismatch: a release is sent as its plain tar, not gzipped");
          const digest = await treeDigest(bytes);
          matched = untarred.filter((k) => k.release.digest === digest);
          if (!matched.length) throw new Error(`kept_mismatch: this tar unpacks to ${digest ?? "no package"}, and no release still to send is that digest`);
        }
        const fresh = matched.filter((k) => !held.has(k.release.digest));
        if (fresh.length) {
          // The space is what the newest catalog keeps: a tar it drops goes once it is served.
          let used = 0;
          for (const k of kept) if (held.has(k.release.digest)) used += (await stat(tarFile(key, k.release.digest))).size;
          if (used + bytes.length > limits.bytes) {
            throw new Error(`kept_over_limit: this publisher keeps ${words(used)} here, and ${words(limits.bytes)} is its space (STRUT_INDEX_KEEP_GB) — this tar is ${words(bytes.length)}`);
          }
          await floor(bytes.length);
          for (const k of fresh) await writeAtomic(tarFile(key, k.release.digest), bytes);
        }
        const { need, have } = await settle(key, prefixes);
        return { have, need };
      });
    },

    async respond({ key, archive: wanted, ifNoneMatch }) {
      const of = Z32_KEY.test(key) ? await downNow() : undefined;
      // A publisher taken down: its catalog and every archive, delisted or not.
      const all = of?.(key);
      if (all) return gone(all);
      const prefixes = Z32_KEY.test(key) ? await deps.prefixesOf(key) : [];
      if (!prefixes.length) return json(404, { error: `no publisher keeps its packages here under ${key}` });
      if (!wanted) {
        const current = await readHeld(key, "current");
        if (!current) return json(404, { error: `${key} has sent no whole catalog here yet` });
        const etag = `"${current.digest}"`;
        const headers = { "content-type": "application/json", "x-content-type-options": "nosniff", "cache-control": "public, no-cache", etag };
        if (matches(ifNoneMatch, etag)) return new Response(null, { status: 304, headers });
        return new Response(bodyOf(current.bytes), { status: 200, headers });
      }
      const { package: pkg, digest, format } = wanted;
      if (!PACKAGE_NAME.test(pkg)) return json(400, { error: `${JSON.stringify(pkg)} is not a package name` });
      if (!PACKAGE_DIGEST.test(digest)) return json(400, { error: "digest=sha256:<64 hex> is required" });
      if (format !== undefined && format !== "tar") return json(400, { error: "format is tar, or left out for the .tar.gz" });
      const down = of?.(key, pkg, digest);
      if (down) return gone(down);
      const got = await archive(key, pkg, digest, prefixes);
      if (got.status === "none") return json(404, { error: `no kept release of ${pkg} at ${digest} here` });
      if (got.status === "dropped") {
        return json(410, { error: `kept_dropped: ${pkg} at ${digest} is no longer kept here — the store keeps the newest ${limits.releases} releases and those a channel points at`, kept: got.kept });
      }
      const plain = format === "tar";
      const etag = plain ? `"${digest}.tar"` : `"${digest}"`;
      const headers = {
        "content-type": plain ? "application/x-tar" : "application/gzip",
        "content-disposition": `attachment; filename="${pkg.replace("/", "-")}-${digest.slice(7, 19)}${plain ? ".tar" : ".tar.gz"}"`,
        "x-content-type-options": "nosniff",
        // Revalidated on every read: a takedown holds at once, behind a cache too.
        "cache-control": "public, no-cache",
        etag,
      };
      if (matches(ifNoneMatch, etag)) return new Response(null, { status: 304, headers });
      return new Response(bodyOf(plain ? got.tar : await promisify(gzip)(got.tar)), { status: 200, headers });
    },

    async local(url) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return undefined;
      }
      const m = KEPT_PATH.exec(parsed.pathname);
      if (!m || !(await deps.prefixesOf(m[1]!)).length) return undefined;
      const [, key, publisher, name] = m as unknown as [string, string, string | undefined, string | undefined];
      const format = parsed.searchParams.get("format");
      return store.respond({
        key,
        ...(publisher !== undefined && name !== undefined
          ? { archive: { package: `${decodeURIComponent(publisher)}/${decodeURIComponent(name)}`, digest: parsed.searchParams.get("digest") ?? "", ...(format !== null ? { format } : {}) } }
          : {}),
      });
    },

    remove: (target) =>
      serial(target.key, async () => {
        if (!target.package) return void (await rm(keyDir(target.key), { recursive: true, force: true }));
        const digests = new Set(target.digest ? [target.digest] : []);
        if (!target.digest) {
          for (const which of ["current", "next"] as const) {
            for (const r of (await readHeld(target.key, which))?.card.packages[target.package]?.releases ?? []) digests.add(r.digest);
          }
        }
        for (const digest of digests) await rm(tarFile(target.key, digest), { force: true });
      }),

    async usage(key) {
      if (!Z32_KEY.test(key)) return undefined;
      try {
        await stat(keyDir(key));
      } catch (err: any) {
        if (err?.code === "ENOENT") return undefined;
        throw err;
      }
      let bytes = 0;
      for (const digest of await heldTars(key)) bytes += (await stat(tarFile(key, digest)).catch(() => ({ size: 0 }))).size;
      return bytes;
    },

    async close() {
      closed = true;
      while (chains.size) await Promise.allSettled([...chains.values()]);
    },
  };
  return store;
}
