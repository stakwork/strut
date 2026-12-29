/**
 * The package INDEX (plans/marketplace.md §7, step 7; HTTP-first,
 * 2026-10-28): this strut as the phone book — a signed card of PUBLISHER
 * rows (prefix → key, where its public catalog is served) that is the trust
 * root for names — and the crawler behind it: the index strut FOLLOWS every
 * listed publisher's public catalog, verified against the row's key, and
 * serves search and package pages over them. The npm experience with no
 * accounts: everything here is derived, and an install re-verifies against
 * the publisher's own catalog. A publisher no one can reach (a desktop)
 * has its row KEPT (./index-kept.ts, plans/store-keeps-the-file.md): it
 * sends its sealed public catalog and its tars here, and the row's `urls`
 * name the copy this index serves — still sealed by the publisher, so the
 * index can keep a file and never change one. What the owner TAKES DOWN
 * (./index-takedowns.ts) is hidden from search, pages and Concept pages,
 * and its kept files answer 410.
 *
 * The index key lives in `publisher.json` beside the publisher's keys
 * (`INDEX`), minted at the first row. The sealed index cards live under
 * `<dataDir>/packages/catalogs/index/` as a publisher's do; the crawl's
 * state — each publisher's last accepted public catalog, or what stopped
 * the read — under `catalogs/index/crawl/`. A publisher's own catalog is
 * read through pk.ts's `fetchCatalog`, so the per-key `seq` rule holds here
 * as on any strut.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { searchSteps } from "../search.js";
import { SCREENSHOT_TYPES } from "../apps/manifest.js";
import type { SecretStore } from "../secret-store.js";
import type { ShellCapability } from "../capabilities.js";
import { fetchArchive } from "./archive.js";
import { resolvePackage, type PackageCache, type ResolvedPackage } from "./cache.js";
import { sameRepoFolder } from "./git-source.js";
import { INSTALL_RECENT_DAYS, InstallCounts, installPingProblem, type InstallPing, type InstallStats, type InstallSummary } from "./index-installs.js";
export type { InstallStats, InstallSummary } from "./index-installs.js";
import { reposProblem } from "./listing.js";
import { CARD_VERSION, PUBLISHER_PREFIX, Z32_KEY, canonicalJson, keyFromSeed, releaseFor, sealCard, type Catalog, type CatalogRelease, type IndexCatalog, type IndexLiveRow, type IndexRow, type UnsignedIndexCatalog } from "./card.js";
export type { IndexLiveRow, IndexRow } from "./card.js";
import { derivePackageDetail, summarizeDetail, type ConceptDetail, type DetailSummary, type PackageDetail, type StepFacts } from "./detail.js";
export type { AppDetail, AppScreenshotDetail, ConceptDetail, DetailSummary, PackageCan, PackageDetail, StepDetail, WorkflowDetail } from "./detail.js";
import { KEEP_DEFAULTS, createKeptStore, isKeptRow, type KeepLimits, type KeptStore } from "./index-kept.js";
import { TAKEDOWN_DAYS, createTakedowns, type Takedowns } from "./index-takedowns.js";
import { fetchCatalog, releaseUrls, tarOf } from "./pk.js";
import { CatalogStore, type CatalogFile } from "./publisher.js";

const KEY_NAME = "INDEX";

export interface IndexInfo {
  /** The index key, z-base-32: what a strut subscribes to (`STRUT_PACKAGE_INDEXES`). */
  key: string;
  createdAt: string;
  /** Where this index's catalog is served, as the card says. */
  urls: string[];
  /** The rows, as the current card has them. */
  publishers: Record<string, IndexRow>;
  /** The crawl: each listed publisher's catalog as last read. */
  crawled: CrawlState[];
  /** The LIVE rows (plans/public-surface.md §8): where each server's public view is. */
  live: Record<string, IndexLiveRow>;
  /** Each live row's public view as last read. */
  liveCrawled: LiveStateBrief[];
  /** The KEPT store (./index-kept.ts): each key's space limit, and the bytes
   *  its tars use on disk, for every key that holds a kept row. */
  kept: { limit: number; used: Record<string, number> };
}

/** A publisher server's public view as the crawl last read it
 *  (`<url>/public`, `<url>/public/concepts`; plans/public-surface.md §8). */
export interface LiveState {
  prefix: string;
  url: string;
  checkedAt: string;
  /** When the listing below was read. */
  readAt?: string;
  listing?: LiveListing;
  concepts?: Array<{ name: string; description?: string; parent?: string; root: string }>;
  /** What stopped the last read (the listing kept is the one before). */
  error?: string;
}
export type LiveStateBrief = Omit<LiveState, "listing" | "concepts"> & { apps?: number; workflows?: number; steps?: number; concepts?: number; runnable?: number };

/** `GET <url>/public`, as the index keeps it (src/public-routes.ts). */
export interface LiveListing {
  workflows: Array<{ name: string; description?: string; category?: string; runs?: boolean; activeVersion?: string }>;
  steps: Array<{ type: string; description?: string; effect?: string }>;
  concepts: Array<{ name: string; description?: string; pages?: number }>;
  apps: Array<{ name: string; version: string; title: string; description?: string; icon?: string }>;
  /** What anyone may RUN there, and for how much (plans/paid-runs.md §2,
   *  decision 25), as the crawl read it — absent from a view read before. */
  runnable?: LiveRunnable[];
  /** What the server says it has been paid, in sats. */
  sales?: LiveSales;
}

/** One item a publisher's server lets anyone run, as the index keeps it:
 *  its price, the credit a run needs to start, and what recent runs were
 *  charged — read off a stranger's server, so every field is checked
 *  (`liveRunnableOf`). The input is read from the publisher when it is run. */
export interface LiveRunnable {
  kind: "workflow" | "step";
  name: string;
  description?: string;
  /** Dollars a run or call. */
  base: number;
  /** Times what the run cost. */
  markup: number;
  /** The most one run may spend, in dollars; null when the item sets none. */
  capUsd: number | null;
  /** The credit a run needs to start, in dollars. */
  reserve: number;
  results: "output" | "run";
  /** The last 30 days: runs, the average charge, and — from a server that
   *  reports them — what they were charged and the runs each day. */
  recent?: { days: number; runs: number; average: number; charged?: number; daily?: number[] };
  /** Every run there, all time, and what they were charged in dollars. */
  total?: { runs: number; charged: number };
}

/** What a server's view says it has been paid for credit, in sats
 *  (src/public-runnable.ts `PublicSales`), as the crawl read it. */
export interface LiveSales {
  sats: number;
  recent: { days: number; sats: number; daily: number[] };
}

/** A list of counts a stranger sent, checked: at most a year of whole numbers. */
function countsOf(v: unknown): number[] | undefined {
  if (!Array.isArray(v) || v.length > 366) return undefined;
  const out = v.map((n) => (typeof n === "number" && Number.isFinite(n) && n >= 0 && n < 1e12 ? Math.floor(n) : NaN));
  return out.every((n) => !Number.isNaN(n)) ? out : undefined;
}

/** `GET <url>/public`'s `sales`, checked; undefined when absent or malformed. */
export function liveSalesOf(raw: unknown): LiveSales | undefined {
  const o = raw as Record<string, unknown> | undefined;
  const rec = o?.["recent"] as Record<string, unknown> | undefined;
  const whole = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e15 ? Math.floor(v) : undefined);
  const sats = whole(o?.["sats"]);
  const days = whole(rec?.["days"]);
  const recentSats = whole(rec?.["sats"]);
  const daily = countsOf(rec?.["daily"]);
  return sats !== undefined && days !== undefined && recentSats !== undefined && daily ? { sats, recent: { days, sats: recentSats, daily } } : undefined;
}

/** The most runnable items the index keeps of one server's view. */
export const LIVE_RUNNABLE_MAX = 500;
const LIVE_TEXT_MAX = 2000;

/** `GET <url>/public`'s `runnable`, checked: only items with a kind, a
 *  name and prices that are numbers the index can show; strings cut. A
 *  server's answer is a stranger's, never trusted as it came. */
export function liveRunnableOf(raw: unknown): LiveRunnable[] {
  if (!Array.isArray(raw)) return [];
  const money = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e9 ? v : undefined);
  const text = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() ? v.slice(0, max) : undefined);
  const out: LiveRunnable[] = [];
  for (const r of raw.slice(0, LIVE_RUNNABLE_MAX)) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const kind = o["kind"] === "workflow" || o["kind"] === "step" ? o["kind"] : undefined;
    const name = text(o["name"], 300);
    const base = money(o["base"] ?? 0);
    const markup = money(o["markup"] ?? 0);
    const reserve = money(o["reserve"] ?? 0);
    const cap = o["capUsd"] === null || o["capUsd"] === undefined ? null : money(o["capUsd"]);
    if (!kind || !name || base === undefined || markup === undefined || reserve === undefined || cap === undefined) continue;
    const description = text(o["description"], LIVE_TEXT_MAX);
    const rec = o["recent"] as Record<string, unknown> | undefined;
    const days = money(rec?.["days"]);
    const runs = money(rec?.["runs"]);
    const average = money(rec?.["average"]);
    const charged = money(rec?.["charged"]);
    const daily = countsOf(rec?.["daily"]);
    const tot = o["total"] as Record<string, unknown> | undefined;
    const totalRuns = money(tot?.["runs"]);
    const totalCharged = money(tot?.["charged"]);
    out.push({
      kind,
      name,
      ...(description ? { description } : {}),
      base,
      markup,
      capUsd: cap,
      reserve,
      results: o["results"] === "run" ? "run" : "output",
      ...(days !== undefined && runs !== undefined && average !== undefined
        ? { recent: { days, runs: Math.floor(runs), average, ...(charged !== undefined ? { charged } : {}), ...(daily ? { daily } : {}) } }
        : {}),
      ...(totalRuns !== undefined && totalCharged !== undefined ? { total: { runs: Math.floor(totalRuns), charged: totalCharged } } : {}),
    });
  }
  return out;
}

/** One item a publisher's public view shows, as the store lists it. */
export interface IndexLiveItem {
  publisher: string;
  /** The publisher server's base: `<url>/public/...` is where to read it. */
  url: string;
  kind: "app" | "workflow" | "step" | "concept";
  name: string;
  title?: string;
  description?: string;
  /** An app's `icon`, a lucide name. */
  icon?: string;
  /** An app's version; a workflow's runs being public; a Concept root's page count. */
  version?: string;
  runs?: boolean;
  pages?: number;
  /** Anyone may run it there (plans/paid-runs.md §10): its price, as the
   *  crawl read it. */
  run?: Omit<LiveRunnable, "kind" | "name" | "description">;
  /** Runnable, and its definition is NOT in the public view: the store reads
   *  its price and input from the server's `/public` listing alone. */
  definition?: false;
}

export interface CrawlState {
  prefix: string;
  key: string;
  /** The last public catalog accepted from the row's key, and which URL served it. */
  accepted?: { seq: number; digest: string; at: string; url: string };
  checkedAt?: string;
  /** What stopped the last read. */
  error?: string;
  /** How many packages the accepted catalog lists. */
  packages?: number;
  /** How many of them have a page derived from their archive (./detail.ts). */
  derived?: number;
  /** The packages the row lists from git (`IndexRow.repos`), and how many
   *  of those repositories the last crawl read. */
  repos?: { listed: number; read: number };
}

/** One search hit: a package's newest public release, with where to get it. */
export interface IndexHit {
  package: string;
  publisher: string;
  key: string;
  urls: string[];
  version: string;
  digest: string;
  description?: string;
  license?: string;
  requires?: CatalogRelease["requires"];
  /** What the release holds — the apps' faces and the counts — once its
   *  archive has been read (./detail.ts). */
  detail?: DetailSummary;
  /** A package the publisher keeps in git: the `git+` ref a box installs
   *  it from, and the commit the index last read. */
  source?: string;
  commit?: string;
  /** A bundle (followed, never installed): the packages it lists. */
  bundle?: string[];
  /** Installs the index counted (./index-installs.ts): all time, and the
   *  last `INSTALL_RECENT_DAYS` days. */
  installs?: InstallSummary;
}

/** A package's page: its releases newest first and the public channels that hold them. */
export interface IndexPackage {
  package: string;
  publisher: string;
  key: string;
  urls: string[];
  description?: string;
  releases: CatalogRelease[];
  channels: Record<string, string>;
  /** When the catalog this comes from was read. */
  readAt: string;
  /** The newest release not yanked, read off its archive (./detail.ts). */
  detail?: PackageDetail;
  /** Why it has no `detail`: the archive could not be fetched or read. */
  detailError?: string;
  /** Kept in git (`IndexRow.repos`): the ref a box installs it from, the
   *  commit the index last read, and a bundle's packages. */
  source?: string;
  commit?: string;
  bundle?: string[];
  /** The installs the index counted (./index-installs.ts). */
  installs?: InstallStats;
}

/** A package's page without its Concept pages' text: what a reader that
 *  draws the tree from names needs (the store, `?docs=0`; a model's brief
 *  page). One page's docs are `concept(name)`'s. */
export function withoutConceptDocs<T extends { detail?: PackageDetail }>(page: T): Omit<T, "detail"> & { detail?: Omit<PackageDetail, "concepts"> & { concepts: Array<Omit<ConceptDetail, "docs">> } } {
  const { detail, ...rest } = page;
  return detail ? { ...rest, detail: { ...detail, concepts: detail.concepts.map(({ docs: _docs, ...c }) => c) } } : rest;
}

/** One Concept page as the index knows it: across every crawled package. */
export interface IndexConcept {
  name: string;
  description?: string;
  /** Every parent, by name. */
  parents?: string[];
  /** The packages that carry a page of this name, newest release each. */
  packages: Array<{ package: string; version: string }>;
  /** The publisher servers whose public view holds a page of this name,
   *  live (plans/public-surface.md §8): its docs are read from there. */
  live?: Array<{ publisher: string; url: string }>;
}

export interface IndexConceptPage extends Omit<IndexConcept, "parents"> {
  docs?: string;
  /** The pages that name this one among their parents. */
  children: Array<{ name: string; description?: string }>;
  /** The page's ancestors, nearest first, through each one's first parent,
   *  as far as the index knows them. */
  parents: Array<{ name: string; description?: string }>;
}

/** A page's parents: a derived page's `parents`, or the one `parent` a
 *  page derived before the new page form kept, or a live view's tree has. */
const parentsOf = (c: { parents?: string[]; parent?: string }): string[] => c.parents ?? (c.parent ? [c.parent] : []);

/** The derived page of one package, as kept on disk: `detail` or the error. */
interface PageFile {
  package: string;
  digest: string;
  version: string;
  derivedAt: string;
  detail?: PackageDetail;
  error?: string;
}

/** The page of a package a row lists from git, as kept on disk: what the
 *  repository's branch held when the index last read it, or why it could
 *  not. A read that fails keeps what the one before read. */
interface RepoPageFile {
  package: string;
  /** The ref the row lists. */
  source: string;
  checkedAt: string;
  digest?: string;
  version?: string;
  commit?: string;
  derivedAt?: string;
  description?: string;
  license?: string;
  requires?: CatalogRelease["requires"];
  bundle?: string[];
  detail?: PackageDetail;
  error?: string;
}

/** How long one read of a listed repository may take. */
const REPO_TIMEOUT_MS = 120_000;


export interface IndexDeps {
  /** The encrypted store the index key is kept in (the publisher's file). */
  secrets: SecretStore;
  /** `<dataDir>/packages/catalogs/index`. */
  dir: string;
  cache: PackageCache;
  /** Where this index's catalog is served, written into every card. */
  urls?: string[];
  /** Why this strut may not mint (its secret store is only obfuscated), or nothing. */
  unsafe?: () => string | undefined;
  /** This strut's registry, for a derived page's flags (./detail.ts). */
  stepInfo?: (type: string) => StepFacts | undefined;
  /** Where a listed repository's bare cache is kept (`<dataDir>/repos/`);
   *  default the package cache's parent. */
  dataDir?: string;
  /** What git runs with (tests). */
  shell?: ShellCapability;
  /** The KEPT store's limits (./index-kept.ts), over `KEEP_DEFAULTS`. */
  keep?: Partial<KeepLimits>;
  /** Free bytes on the kept store's disk (tests); default `statfs`. */
  freeBytes?: (dir: string) => Promise<number>;
  /** The days a takedown's kept files are kept (./index-takedowns.ts), default `TAKEDOWN_DAYS`. */
  takedownDays?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface IndexScreenshot {
  bytes: Buffer;
  /** Its media type, by extension (`SCREENSHOT_TYPES`). */
  type: string;
  /** The release it is from. */
  digest: string;
}

export interface PackageIndex {
  /** The index as it is; undefined before its key is minted. */
  info(): Promise<IndexInfo | undefined>;
  /** Add or change a row (the key minted first when there is none), re-seal the card, and read that publisher now —
   *  or, with `crawl: false`, at the caller's call (`crawl({ prefix })`). */
  setRow(prefix: string, row: IndexRow, opts?: { crawl?: boolean }): Promise<IndexInfo>;
  /** Drop a row and re-seal; the crawl's state for it goes. A kept row that
   *  was its key's last takes the publisher down (./index-takedowns.ts), `by` the owner. */
  removeRow(prefix: string, opts?: { by?: string }): Promise<boolean>;
  /** The current sealed card, or one by digest. */
  catalog(digest?: string): Promise<CatalogFile | undefined>;
  /** Read every listed publisher's public catalog — or the rows whose key is `key`. */
  crawl(filter?: { key?: string; prefix?: string }): Promise<CrawlState[]>;
  /** Packages across every crawled catalog, every word of `q` in the name or description; all of them with no query. */
  search(q: string, limit?: number): Promise<IndexHit[]>;
  /** One package's page, or undefined when no listed publisher's catalog has it. */
  package(name: string): Promise<IndexPackage | undefined>;
  /** One of an app's screenshots in a package's current release: only a
   *  path its derived page lists, read from the index's cache. With
   *  `digest`, only when that is still the current release. */
  screenshot(name: string, path: string, digest?: string): Promise<IndexScreenshot | undefined>;
  /** Every Concept page across the crawled packages (every word of `q` in the name or description). */
  concepts(q?: string): Promise<IndexConcept[]>;
  /** One Concept page with its docs, children and parents; undefined when no package carries it. */
  concept(name: string): Promise<IndexConceptPage | undefined>;
  /** Add or change a LIVE row (the key minted first when there is none), re-seal the card, and read that view now
   *  (with `crawl: false`, at the next crawl of its prefix). */
  setLive(prefix: string, row: IndexLiveRow, opts?: { crawl?: boolean }): Promise<IndexInfo>;
  /** Drop a live row and re-seal; its crawl state goes. */
  removeLive(prefix: string): Promise<boolean>;
  /** The items the live rows' public views show (every word of `q` in the name, title, description or publisher). */
  live(q?: string): Promise<IndexLiveItem[]>;
  /** Read each repository as the crawl would, anonymously: throws
   *  `listing_repo_invalid:` naming the first that cannot be read or holds
   *  another package than its name (the requests desk's check). */
  checkRepos(repos: Record<string, string>): Promise<void>;
  /** A box's ping (./index-installs.ts): counted when the package is listed
   *  here and the ping's source is where the row says it comes from — the
   *  row's key for a catalog's package, the row's repository for one kept
   *  in git. Throws `index_install_invalid:` for a ping of the wrong shape. */
  countInstall(ping: InstallPing): Promise<{ counted: boolean; reason?: string }>;
  /** A package's installs; zeros when none was counted. */
  installs(name: string): InstallStats;
  /** Wait for the takedowns' sweep, the kept store's sends under way and
   *  the crawls in flight, start none after, and close the installs file:
   *  nothing is written or deleted under the index's folder once it returns. */
  close(): Promise<void>;
  /** The KEPT store (./index-kept.ts): the catalogs and tars publishers with
   *  a kept row send here, served at the address their row names. */
  kept: KeptStore;
  /** REPORTS AND TAKEDOWNS (./index-takedowns.ts): what anyone reports, and
   *  what the owner takes down — hidden here, its kept files answered 410. */
  takedowns: Takedowns;
}

interface IndexRecord {
  key: string;
  seed: string;
  createdAt: string;
}

/** A row as a person writes it, checked, or the reason it is not one. */
export function indexRowProblem(prefix: unknown, row: unknown): string | undefined {
  if (typeof prefix !== "string" || !PUBLISHER_PREFIX.test(prefix)) return "the prefix is a publisher's: [a-z][a-z0-9-]*, at most 64 characters";
  const r = row as Partial<IndexRow> | undefined;
  if (!r || typeof r !== "object") return "a row is { key, urls, description?, url?, repos? }";
  if (typeof r.key !== "string" || !Z32_KEY.test(r.key)) return "key is the publisher's PUBLIC key in z-base-32 (52 characters)";
  if (r.repos !== undefined) {
    const problem = reposProblem(prefix, r.repos, { local: true });
    if (problem) return problem;
  }
  // A publisher that keeps every package in git may have no catalog to read.
  const gitOnly = !!r.repos && Object.keys(r.repos).length > 0;
  if (!Array.isArray(r.urls) || (r.urls.length === 0 && !gitOnly) || !r.urls.every((u) => typeof u === "string" && /^https?:\/\/\S+$/.test(u))) {
    return "urls is a non-empty list of http(s) URLs where the publisher's public catalog is served (empty only beside repos)";
  }
  if (r.description !== undefined && typeof r.description !== "string") return "description is a string";
  if (r.url !== undefined && (typeof r.url !== "string" || !/^https?:\/\/\S+$/.test(r.url))) return "url is a homepage, an http(s) URL";
  return undefined;
}

/** A live row as a person writes it, checked, or the reason it is not one. */
export function liveRowProblem(prefix: unknown, row: unknown): string | undefined {
  if (typeof prefix !== "string" || !PUBLISHER_PREFIX.test(prefix)) return "the prefix is a publisher's: [a-z][a-z0-9-]*, at most 64 characters";
  const r = row as Partial<IndexLiveRow> | undefined;
  if (!r || typeof r !== "object") return "a live row is { url, description? }";
  if (Object.keys(r).some((k) => k !== "url" && k !== "description")) return "a live row is { url, description? }";
  if (typeof r.url !== "string" || !/^https?:\/\/[^\s?#]+$/.test(r.url)) return "url is the server's base, an http(s) URL with no query (https://<swarm>:3355/lab)";
  if (r.description !== undefined && typeof r.description !== "string") return "description is a string";
  return undefined;
}

/** How long one read of a live view may take. */
const LIVE_TIMEOUT_MS = 15_000;

/** Whether a package's name is under a publisher's prefix. A catalog may
 *  list any name its key signs; the index lists only what the row's prefix
 *  covers, since the row is what binds a prefix to a key. */
function underPrefix(prefix: string, pkg: string): boolean {
  return pkg.startsWith(`${prefix}/`);
}

export function createPackageIndex(deps: IndexDeps): PackageIndex {
  const cards = new CatalogStore(deps.dir);
  const crawlDir = join(deps.dir, "crawl");
  const stateFile = (prefix: string) => join(crawlDir, `${prefix}.json`);
  const cardFile = (prefix: string) => join(crawlDir, `${prefix}.catalog.json`);
  // The derived pages (./detail.ts), one file per package under its
  // prefix's folder — apart from the state files `crawledPrefixes` lists.
  const pagesDir = (prefix: string) => join(crawlDir, "pages", prefix);
  const pageFile = (prefix: string, name: string) => join(pagesDir(prefix), `${name.slice(prefix.length + 1)}.json`);
  // A live row's view, apart from the catalog state files.
  const liveDir = join(crawlDir, "live");
  const liveFile = (prefix: string) => join(liveDir, `${prefix}.json`);
  // The pages of the packages a row lists from git, apart from the catalog's.
  const repoPagesDir = (prefix: string) => join(crawlDir, "repos", prefix);
  const repoPageFile = (prefix: string, name: string) => join(repoPagesDir(prefix), `${name.slice(prefix.length + 1)}.json`);
  const now = () => deps.now?.() ?? Date.now();

  // The KEPT store (./index-kept.ts): what a publisher with a kept row sends
  // here. The crawl reads a kept row's catalog and archives from it, never
  // over the network: `crawlFetch` answers the store's own URLs from disk.
  const kept = createKeptStore({
    dir: join(deps.dir, "kept"),
    limits: { ...KEEP_DEFAULTS, ...deps.keep },
    prefixesOf: async (key) => Object.entries(await rows()).filter(([, row]) => row.key === key && isKeptRow(row)).map(([prefix]) => prefix),
    onCurrent: (key) => void index.crawl({ key }).catch(() => undefined),
    ...(deps.freeBytes ? { freeBytes: deps.freeBytes } : {}),
    takenDown: () => takedowns.of(),
  });
  // What anyone reports and the owner takes down: only a package the store
  // shows is reported, and only a key it lists or keeps files for is taken down.
  const takedowns = createTakedowns({
    dir: deps.dir,
    days: deps.takedownDays ?? TAKEDOWN_DAYS,
    keyOf: async (pkg, digest) => {
      const page = await index.package(pkg);
      return page && (!digest || page.releases.some((r) => r.digest === digest)) ? page.key : undefined;
    },
    known: async (key) => Object.values(await rows()).some((row) => row.key === key) || (await kept.usage(key)) !== undefined,
    deleteFiles: (target) => kept.remove(target),
    onRestore: (key) => void index.crawl({ key }).catch(() => undefined),
    now,
  });
  const crawlFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    (await kept.local(String(input instanceof Request ? input.url : input))) ?? (deps.fetch ?? fetch)(input, init)) as typeof fetch;

  // The installs (./index-installs.ts): opened on the first ping; a read
  // before any ping reads zeros and makes no file.
  const installsFile = join(deps.dir, "installs.db");
  let installsDb: InstallCounts | undefined;
  const counts = (create: boolean): InstallCounts | undefined => {
    if (installsDb) return installsDb;
    if (!create && !existsSync(installsFile)) return undefined;
    return (installsDb = InstallCounts.open(installsFile));
  };
  const noInstalls = (): InstallStats => ({ total: 0, boxes: 0, recent: { days: INSTALL_RECENT_DAYS, installs: 0, boxes: 0, daily: Array.from({ length: INSTALL_RECENT_DAYS }, () => 0) } });

  const read = async (): Promise<IndexRecord | undefined> => {
    const raw = await deps.secrets.get(KEY_NAME);
    return raw ? (JSON.parse(raw) as IndexRecord) : undefined;
  };
  let minting: Promise<IndexRecord> | undefined;
  const ensure = async (): Promise<IndexRecord> => {
    const have = await read();
    if (have) return have;
    const why = deps.unsafe?.();
    if (why) throw new Error(`publisher_unsafe_key: ${why}`);
    minting ??= (async () => {
      const seed = randomBytes(32);
      const record: IndexRecord = { key: keyFromSeed(seed).key, createdAt: new Date().toISOString(), seed: seed.toString("hex") };
      await deps.secrets.set(KEY_NAME, JSON.stringify(record));
      return record;
    })().finally(() => {
      minting = undefined;
    });
    return minting;
  };

  const base = async (): Promise<Omit<UnsignedIndexCatalog, "key">> => {
    const cur = await cards.current();
    if (!cur) return { v: CARD_VERSION, seq: 0, publishers: {} };
    const { sig: _sig, key: _key, ...rest } = structuredClone(cur.card as unknown as IndexCatalog);
    return rest;
  };
  const seal = async (card: Omit<UnsignedIndexCatalog, "key">): Promise<CatalogFile> => {
    const record = await ensure();
    const { privateKey, key } = keyFromSeed(Buffer.from(record.seed, "hex"));
    const now = Math.floor((deps.now?.() ?? Date.now()) * 1000);
    const next: UnsignedIndexCatalog = { ...card, v: CARD_VERSION, key, seq: Math.max(now, card.seq + 1), ...(deps.urls?.length ? { urls: deps.urls } : {}) };
    if (!deps.urls?.length) delete next.urls;
    return cards.put(sealCard(next, privateKey, "index") as unknown as Catalog);
  };

  // The card names where it is served (`urls`, STRUT_INDEX_URLS), so a reader
  // that holds it follows a move. A row's change seals them in; an index told
  // other addresses than its card names (it moved) seals them in once, as its
  // card is next asked for.
  let resealing: Promise<CatalogFile> | undefined;
  const currentCard = async (): Promise<CatalogFile | undefined> => {
    const cur = await cards.current();
    const named = (cur?.card as unknown as IndexCatalog | undefined)?.urls ?? [];
    if (!cur || JSON.stringify(named) === JSON.stringify(deps.urls ?? [])) return cur;
    resealing ??= base()
      .then(seal)
      .finally(() => {
        resealing = undefined;
      });
    return resealing;
  };

  // ── the crawl ──────────────────────────────────────────────────────────
  const readState = async (prefix: string): Promise<CrawlState | undefined> => {
    try {
      return JSON.parse(await readFile(stateFile(prefix), "utf8")) as CrawlState;
    } catch (err: any) {
      if (err?.code === "ENOENT") return undefined;
      throw err;
    }
  };
  const writeFileAtomic = async (file: string, text: string | Buffer) => {
    await mkdir(crawlDir, { recursive: true });
    const tmp = `${file}.${randomBytes(4).toString("hex")}`;
    await writeFile(tmp, text);
    await rename(tmp, file);
  };
  /** The accepted catalog of a prefix, from its file. */
  const cardOf = async (prefix: string): Promise<Catalog | undefined> => {
    try {
      return JSON.parse(await readFile(cardFile(prefix), "utf8")) as Catalog;
    } catch (err: any) {
      if (err?.code === "ENOENT") return undefined;
      throw err;
    }
  };
  const readPage = async (prefix: string, name: string): Promise<PageFile | undefined> => {
    try {
      const page = JSON.parse(await readFile(pageFile(prefix, name), "utf8")) as PageFile;
      // A page derived before the new Concept page form kept one `parent`.
      for (const c of page.detail?.concepts ?? []) {
        const parents = parentsOf(c);
        delete (c as { parent?: string }).parent;
        if (parents.length) c.parents = parents;
      }
      return page;
    } catch (err: any) {
      if (err?.code === "ENOENT") return undefined;
      throw err;
    }
  };
  /** The page of every package under the prefix at its newest release not
   *  yanked: the archive fetched by digest from the route beside the catalog
   *  (then the release's own `urls`) into the cache — the mirror §7 allows —
   *  and read into its detail. One at a time; a page already derived for
   *  that digest is kept; a fetch that fails is recorded on the page and
   *  tried again at the next crawl. Never the catalog's acceptance: a
   *  publisher whose archives are slow is still listed. */
  const derivePages = async (prefix: string, card: Catalog, url: string): Promise<number> => {
    let derived = 0;
    for (const pkg of Object.keys(card.packages).sort()) {
      if (!underPrefix(prefix, pkg)) continue;
      const release = releaseFor(card, pkg);
      if (!release) continue;
      const have = await readPage(prefix, pkg);
      if (have?.digest === release.digest && have.detail) {
        derived++;
        continue;
      }
      const page: PageFile = { package: pkg, digest: release.digest, version: release.version, derivedAt: new Date().toISOString() };
      try {
        const info = await fetchArchive({ urls: releaseUrls(url, pkg, release), digest: release.digest, cache: deps.cache, package: pkg, ...tarOf(release), fetch: crawlFetch });
        page.detail = await derivePackageDetail(info, { ...(deps.stepInfo ? { stepInfo: deps.stepInfo } : {}) });
        derived++;
      } catch (err) {
        page.error = (err instanceof Error ? err.message : String(err)).replace(/\?[^\s;]*/g, "");
      }
      await mkdir(pagesDir(prefix), { recursive: true });
      await writeFileAtomic(pageFile(prefix, pkg), JSON.stringify(page));
    }
    return derived;
  };
  const readRepoPage = async (prefix: string, name: string): Promise<RepoPageFile | undefined> => {
    try {
      return JSON.parse(await readFile(repoPageFile(prefix, name), "utf8")) as RepoPageFile;
    } catch (err: any) {
      if (err?.code === "ENOENT") return undefined;
      throw err;
    }
  };
  /** A listed repository's branch, read as anyone reads it — no token,
   *  whatever this strut holds, so a private repository is never shown —
   *  into the cache by digest. Refuses a branch whose package is not `name`. */
  const resolveRepo = async (name: string, ref: string, known?: { commit: string; digest: string }): Promise<ResolvedPackage> => {
    const info = await resolvePackage(ref, {
      cache: deps.cache,
      dataDir: deps.dataDir ?? dirname(deps.cache.root),
      gitSecret: () => undefined,
      branch: true,
      timeoutMs: REPO_TIMEOUT_MS,
      ...(deps.shell ? { shell: deps.shell } : {}),
      ...(known ? { known } : {}),
    });
    if (info.manifest.package !== name) throw new Error(`index_repo_mismatch: ${ref} holds the package ${info.manifest.package}, and the row lists it as ${name}`);
    return info;
  };
  /** One listed package's page: its branch read again, and its page derived
   *  when the commit holds another release. A failed read keeps the page
   *  read before and says why; a branch holding another package has none. */
  const readRepoInto = async (name: string, ref: string, prev: RepoPageFile | undefined): Promise<RepoPageFile> => {
    const at = new Date(now()).toISOString();
    const same = prev?.source === ref ? prev : undefined;
    try {
      const info = await resolveRepo(name, ref, same?.commit && same.digest ? { commit: same.commit, digest: same.digest } : undefined);
      if (same?.digest === info.digest && same.detail) {
        const { error: _gone, ...kept } = same;
        return { ...kept, ...(info.commit ? { commit: info.commit } : {}), checkedAt: at };
      }
      const m = info.manifest;
      const page: RepoPageFile = {
        package: name,
        source: ref,
        checkedAt: at,
        digest: info.digest,
        version: m.version,
        ...(info.commit ? { commit: info.commit } : {}),
        derivedAt: at,
        ...(m.description !== undefined ? { description: m.description } : {}),
        ...(m.license ? { license: m.license } : {}),
        ...(m.requires ? { requires: m.requires as CatalogRelease["requires"] } : {}),
        ...(m.bundle ? { bundle: [...m.bundle] } : {}),
      };
      try {
        page.detail = await derivePackageDetail(info, { ...(deps.stepInfo ? { stepInfo: deps.stepInfo } : {}) });
      } catch (err) {
        page.error = err instanceof Error ? err.message : String(err);
      }
      return page;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      // Another package on the branch: nothing of the page before is this name's.
      if (same && !error.startsWith("index_repo_mismatch:")) return { ...same, checkedAt: at, error };
      return { package: name, source: ref, checkedAt: at, error };
    }
  };
  /** Every package the row lists from git, one at a time; the pages of
   *  names it no longer lists go. */
  const deriveRepoPages = async (prefix: string, row: IndexRow): Promise<{ listed: number; read: number }> => {
    const repos = row.repos ?? {};
    const names = Object.keys(repos).filter((n) => underPrefix(prefix, n)).sort();
    let read = 0;
    for (const name of names) {
      const page = await readRepoInto(name, repos[name]!, await readRepoPage(prefix, name));
      if (page.digest && !page.error) read++;
      await mkdir(repoPagesDir(prefix), { recursive: true });
      await writeFileAtomic(repoPageFile(prefix, name), JSON.stringify(page));
    }
    for (const f of await readdir(repoPagesDir(prefix)).catch(() => [] as string[])) {
      if (f.endsWith(".json") && !names.includes(`${prefix}/${f.slice(0, -".json".length)}`)) await rm(join(repoPagesDir(prefix), f), { force: true });
    }
    return { listed: names.length, read };
  };
  /** The catalog's packages and the git ones, a row at a time. */
  const crawlOne = async (prefix: string, row: IndexRow): Promise<CrawlState> => {
    const state = row.urls.length ? await crawlCatalog(prefix, row) : { prefix, key: row.key, checkedAt: new Date(now()).toISOString() };
    if (row.repos && Object.keys(row.repos).length) state.repos = await deriveRepoPages(prefix, row);
    else await rm(repoPagesDir(prefix), { recursive: true, force: true });
    await writeFileAtomic(stateFile(prefix), JSON.stringify(state));
    return state;
  };
  const crawlCatalog = async (prefix: string, row: IndexRow): Promise<CrawlState> => {
    const prev = await readState(prefix);
    const at = new Date().toISOString();
    const state: CrawlState = { prefix, key: row.key, ...(prev?.key === row.key && prev.accepted ? { accepted: prev.accepted, packages: prev.packages, ...(prev.derived !== undefined ? { derived: prev.derived } : {}) } : {}), checkedAt: at };
    const failures: string[] = [];
    for (const url of row.urls) {
      try {
        const { card, digest } = await fetchCatalog(row.key, url, { cache: deps.cache, fetch: crawlFetch });
        if (state.accepted?.digest !== digest || !existsSync(cardFile(prefix))) await writeFileAtomic(cardFile(prefix), canonicalJson(card));
        state.accepted = { seq: card.seq, digest, at, url };
        state.packages = Object.keys(card.packages).filter((pkg) => underPrefix(prefix, pkg)).length;
        delete state.error;
        await writeFileAtomic(stateFile(prefix), JSON.stringify(state));
        state.derived = await derivePages(prefix, card, url);
        await writeFileAtomic(stateFile(prefix), JSON.stringify(state));
        return state;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // A rollback or a conflict is the key's word against this host: say so, try the next.
        failures.push(`${url.split("?")[0]}: ${msg}`);
      }
    }
    state.error = failures.join("; ");
    await writeFileAtomic(stateFile(prefix), JSON.stringify(state));
    return state;
  };
  const readLive = async (prefix: string): Promise<LiveState | undefined> => {
    try {
      return JSON.parse(await readFile(liveFile(prefix), "utf8")) as LiveState;
    } catch (err: any) {
      if (err?.code === "ENOENT") return undefined;
      throw err;
    }
  };
  /** Read a live row's public view: the listing and the Concept trees, as
   *  anyone reads them (no credential). A failure keeps the view read
   *  before and says why. */
  const crawlLiveOne = async (prefix: string, row: IndexLiveRow): Promise<LiveState> => {
    const prev = await readLive(prefix);
    const base = row.url.replace(/\/+$/, "");
    const state: LiveState = { prefix, url: base, checkedAt: new Date().toISOString(), ...(prev?.url === base && prev.listing ? { readAt: prev.readAt, listing: prev.listing, concepts: prev.concepts } : {}) };
    const get = async (path: string): Promise<unknown> => {
      const res = await (deps.fetch ?? fetch)(`${base}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(LIVE_TIMEOUT_MS) });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`${path}: ${res.status} ${res.statusText}`);
      }
      return res.json();
    };
    try {
      const listing = (await get("/public")) as Partial<LiveListing>;
      const tree = listing.concepts?.length ? ((await get("/public/concepts")) as { concepts?: LiveState["concepts"] }).concepts ?? [] : [];
      const runnable = liveRunnableOf((listing as { runnable?: unknown }).runnable);
      const sales = liveSalesOf((listing as { sales?: unknown }).sales);
      state.listing = { workflows: listing.workflows ?? [], steps: listing.steps ?? [], concepts: listing.concepts ?? [], apps: listing.apps ?? [], ...(runnable.length ? { runnable } : {}), ...(sales ? { sales } : {}) };
      state.concepts = tree.map((c) => ({ name: c.name, ...(c.description ? { description: c.description } : {}), ...(c.parent ? { parent: c.parent } : {}), root: c.root }));
      state.readAt = state.checkedAt;
      delete state.error;
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
    }
    await mkdir(liveDir, { recursive: true });
    const tmp = `${liveFile(prefix)}.${randomBytes(4).toString("hex")}`;
    await writeFile(tmp, JSON.stringify(state));
    await rename(tmp, liveFile(prefix));
    return state;
  };
  // Set by close(): no crawl starts after it, the one a kept catalog's change starts included.
  let closed = false;
  const liveInFlight = new Map<string, Promise<LiveState>>();
  const crawlLive = (prefix: string, row: IndexLiveRow): Promise<LiveState> => {
    const running = liveInFlight.get(prefix);
    if (running) return running;
    if (closed) return Promise.resolve({ prefix, url: row.url, checkedAt: "" });
    const p = crawlLiveOne(prefix, row).finally(() => liveInFlight.delete(prefix));
    liveInFlight.set(prefix, p);
    return p;
  };
  const liveRows = async (): Promise<Record<string, IndexLiveRow>> => ((await cards.current())?.card as unknown as IndexCatalog | undefined)?.live ?? {};
  const liveStates = async (): Promise<LiveState[]> => {
    const out: LiveState[] = [];
    for (const [prefix, row] of Object.entries(await liveRows())) out.push((await readLive(prefix)) ?? { prefix, url: row.url, checkedAt: "" });
    return out.sort((a, b) => a.prefix.localeCompare(b.prefix));
  };
  const briefOf = ({ listing, concepts, ...rest }: LiveState): LiveStateBrief => ({
    ...rest,
    ...(listing ? { apps: listing.apps.length, workflows: listing.workflows.length, steps: listing.steps.length, ...(listing.runnable?.length ? { runnable: listing.runnable.length } : {}) } : {}),
    ...(concepts ? { concepts: concepts.length } : {}),
  });

  // One crawl of a prefix at a time; a call arriving mid-crawl schedules one
  // follow-up pass so a state change (restore, new kept catalog) is never lost.
  const inFlight = new Map<string, Promise<CrawlState>>();
  const pendingCrawl = new Map<string, IndexRow>();
  const crawlPrefix = (prefix: string, row: IndexRow): Promise<CrawlState> => {
    const running = inFlight.get(prefix);
    if (running) {
      pendingCrawl.set(prefix, row);
      return running.then(() => inFlight.get(prefix) ?? running);
    }
    if (closed) return Promise.resolve({ prefix, key: row.key });
    const p = crawlOne(prefix, row).finally(() => {
      inFlight.delete(prefix);
      const next = pendingCrawl.get(prefix);
      if (next && !closed) {
        pendingCrawl.delete(prefix);
        void crawlPrefix(prefix, next).catch(() => undefined);
      }
    });
    inFlight.set(prefix, p);
    return p;
  };

  const rows = async (): Promise<Record<string, IndexRow>> => ((await cards.current())?.card as unknown as IndexCatalog | undefined)?.publishers ?? {};
  const states = async (publishers: Record<string, IndexRow>): Promise<CrawlState[]> =>
    (await Promise.all(Object.entries(publishers).map(async ([prefix, row]) => (await readState(prefix)) ?? { prefix, key: row.key }))).sort((a, b) => a.prefix.localeCompare(b.prefix));

  const info = async (): Promise<IndexInfo | undefined> => {
    const record = await read();
    if (!record) return undefined;
    const cur = (await cards.current())?.card as unknown as IndexCatalog | undefined;
    const publishers = cur?.publishers ?? {};
    const used: Record<string, number> = {};
    for (const row of Object.values(publishers)) if (isKeptRow(row)) used[row.key] = (await kept.usage(row.key)) ?? 0;
    return {
      key: record.key,
      createdAt: record.createdAt,
      urls: cur?.urls ?? deps.urls ?? [],
      publishers,
      crawled: await states(publishers),
      live: cur?.live ?? {},
      liveCrawled: (await liveStates()).map(briefOf),
      kept: { limit: { ...KEEP_DEFAULTS, ...deps.keep }.bytes, used },
    };
  };

  /** A row's git packages that have a page: read, and holding their name. */
  const repoPagesOf = async (prefix: string, row: IndexRow): Promise<Array<RepoPageFile & { digest: string; version: string }>> => {
    const out: Array<RepoPageFile & { digest: string; version: string }> = [];
    for (const name of Object.keys(row.repos ?? {}).sort()) {
      if (!underPrefix(prefix, name)) continue;
      const page = await readRepoPage(prefix, name);
      if (page?.digest && page.version && page.source === row.repos![name]) out.push(page as RepoPageFile & { digest: string; version: string });
    }
    return out;
  };
  const hitsOf = async (): Promise<IndexHit[]> => {
    const out: IndexHit[] = [];
    const down = await takedowns.of();
    for (const [prefix, row] of Object.entries(await rows())) {
      for (const page of await repoPagesOf(prefix, row)) {
        if (down(row.key, page.package, page.digest)) continue;
        out.push({
          package: page.package,
          publisher: prefix,
          key: row.key,
          urls: row.urls,
          version: page.version,
          digest: page.digest,
          ...(page.description !== undefined ? { description: page.description } : {}),
          ...(page.license ? { license: page.license } : {}),
          ...(page.requires ? { requires: page.requires } : {}),
          ...(page.detail ? { detail: summarizeDetail(page.detail) } : {}),
          source: page.source,
          ...(page.commit ? { commit: page.commit } : {}),
          ...(page.bundle ? { bundle: page.bundle } : {}),
        });
      }
      const card = await cardOf(prefix);
      if (!card) continue;
      for (const [pkg, entry] of Object.entries(card.packages)) {
        // The row binds the prefix to the key: a name under another prefix is not this row's to list.
        if (!underPrefix(prefix, pkg)) continue;
        // A name the row lists from git is read from git.
        if (row.repos && Object.hasOwn(row.repos, pkg)) continue;
        const release = releaseFor(card, pkg);
        // Hidden while the release it shows is taken down, or the package, or the publisher.
        if (!release || down(row.key, pkg, release.digest)) continue;
        const page = await readPage(prefix, pkg);
        out.push({
          package: pkg,
          publisher: prefix,
          key: row.key,
          urls: row.urls,
          version: release.version,
          digest: release.digest,
          ...(entry.description !== undefined ? { description: entry.description } : {}),
          ...(release.license ? { license: release.license } : {}),
          ...(release.requires ? { requires: release.requires } : {}),
          ...(page?.detail && page.digest === release.digest ? { detail: summarizeDetail(page.detail) } : {}),
        });
      }
    }
    return out.sort((a, b) => a.package.localeCompare(b.package));
  };
  /** Every derived page, at the release the catalog lists today. */
  const pagesOf = async (): Promise<Array<{ package: string; version: string; detail: PackageDetail }>> => {
    const out: Array<{ package: string; version: string; detail: PackageDetail }> = [];
    const down = await takedowns.of();
    for (const [prefix, row] of Object.entries(await rows())) {
      for (const page of await repoPagesOf(prefix, row)) if (page.detail && !down(row.key, page.package, page.digest)) out.push({ package: page.package, version: page.version, detail: page.detail });
      const card = await cardOf(prefix);
      if (!card) continue;
      for (const pkg of Object.keys(card.packages)) {
        if (!underPrefix(prefix, pkg)) continue;
        if (row.repos && Object.hasOwn(row.repos, pkg)) continue;
        const release = releaseFor(card, pkg);
        const page = release && !down(row.key, pkg, release.digest) ? await readPage(prefix, pkg) : undefined;
        if (page?.detail && page.digest === release!.digest) out.push(page as PageFile & { detail: PackageDetail });
      }
    }
    return out.sort((a, b) => a.package.localeCompare(b.package));
  };
  /** The Concept pages across every package, one entry per name: the first
   *  package (by name) gives the description and parents, every one is listed. */
  const conceptsOf = async (): Promise<Map<string, IndexConcept & { docs?: string }>> => {
    const out = new Map<string, IndexConcept & { docs?: string }>();
    for (const page of await pagesOf()) {
      for (const c of page.detail.concepts) {
        const have = out.get(c.name);
        const parents = parentsOf(c);
        if (have) {
          have.packages.push({ package: page.package, version: page.version });
          if (!have.description && c.description) have.description = c.description;
          if (!have.parents && parents.length) have.parents = parents;
          if (!have.docs && c.docs) have.docs = c.docs;
          continue;
        }
        out.set(c.name, {
          name: c.name,
          ...(c.description ? { description: c.description } : {}),
          ...(parents.length ? { parents } : {}),
          ...(c.docs ? { docs: c.docs } : {}),
          packages: [{ package: page.package, version: page.version }],
        });
      }
    }
    // The live views' trees (plans/public-surface.md §8): names, descriptions
    // and parents here; a page's docs are read from its publisher, live.
    for (const st of await liveStates()) {
      for (const c of st.concepts ?? []) {
        const from = { publisher: st.prefix, url: st.url };
        const have = out.get(c.name);
        const parents = parentsOf(c);
        if (have) {
          (have.live ??= []).push(from);
          if (!have.description && c.description) have.description = c.description;
          if (!have.parents && parents.length) have.parents = parents;
          continue;
        }
        out.set(c.name, {
          name: c.name,
          ...(c.description ? { description: c.description } : {}),
          ...(parents.length ? { parents } : {}),
          packages: [],
          live: [from],
        });
      }
    }
    return out;
  };

  const index: PackageIndex = {
    info,
    kept,
    takedowns,
    async setRow(prefix, row, opts = {}) {
      const problem = indexRowProblem(prefix, row);
      if (problem) throw new Error(`index_row_invalid: ${problem}`);
      const card = await base();
      const clean: IndexRow = {
        key: row.key,
        urls: [...row.urls],
        ...(row.description !== undefined ? { description: row.description } : {}),
        ...(row.url !== undefined ? { url: row.url } : {}),
        ...(row.repos && Object.keys(row.repos).length ? { repos: { ...row.repos } } : {}),
      };
      card.publishers = { ...card.publishers, [prefix]: clean };
      await seal(card);
      // A row with another key starts the crawl over: the old catalog is not this key's.
      const prev = await readState(prefix);
      if (prev && prev.key !== clean.key) await rm(cardFile(prefix), { force: true });
      if (opts.crawl !== false) await crawlPrefix(prefix, clean);
      return (await info())!;
    },
    async removeRow(prefix, opts = {}) {
      const card = await base();
      if (!Object.hasOwn(card.publishers, prefix)) return false;
      const { [prefix]: gone, ...rest } = card.publishers;
      // A kept row delisted is its publisher taken down when it was the key's
      // last: its kept files go after the takedown's days, not at once.
      if (isKeptRow(gone!) && !Object.values(rest).some((row) => row.key === gone!.key && isKeptRow(row))) {
        await takedowns.takeDown({ key: gone!.key, reason: "delisted", ...(opts.by ? { by: opts.by } : {}) });
      }
      card.publishers = rest;
      await seal(card);
      pendingCrawl.delete(prefix);
      await inFlight.get(prefix)?.catch(() => undefined);
      await rm(stateFile(prefix), { force: true });
      await rm(cardFile(prefix), { force: true });
      await rm(pagesDir(prefix), { recursive: true, force: true });
      await rm(repoPagesDir(prefix), { recursive: true, force: true });
      return true;
    },
    async setLive(prefix, row, opts = {}) {
      const problem = liveRowProblem(prefix, row);
      if (problem) throw new Error(`index_row_invalid: ${problem}`);
      const card = await base();
      const clean: IndexLiveRow = { url: row.url.replace(/\/+$/, ""), ...(row.description !== undefined ? { description: row.description } : {}) };
      card.live = { ...(card.live ?? {}), [prefix]: clean };
      await seal(card);
      if (opts.crawl !== false) await crawlLive(prefix, clean);
      return (await info())!;
    },
    async removeLive(prefix) {
      const card = await base();
      if (!card.live || !Object.hasOwn(card.live, prefix)) return false;
      const { [prefix]: _gone, ...rest } = card.live;
      card.live = rest;
      if (!Object.keys(rest).length) delete card.live;
      await seal(card);
      await rm(liveFile(prefix), { force: true });
      return true;
    },
    async live(q = "") {
      const items: IndexLiveItem[] = [];
      for (const st of await liveStates()) {
        const l = st.listing;
        if (!l) continue;
        const at = { publisher: st.prefix, url: st.url };
        // Its price, beside the item when its definition is public too, else
        // an item of its own (decision 11: runnable is not readable).
        const runOf = (kind: "workflow" | "step", name: string) => {
          const r = l.runnable?.find((x) => x.kind === kind && x.name === name);
          if (!r) return undefined;
          const { kind: _k, name: _n, description: _d, ...run } = r;
          return run;
        };
        // Its icon is a lucide NAME, read off a stranger's server: the store
        // draws it from the index's own lucide (`GET /index/icons/:name`).
        for (const a of l.apps) items.push({ ...at, kind: "app", name: a.name, title: a.title, ...(a.description ? { description: a.description } : {}), ...(typeof a.icon === "string" && /^[a-z0-9-]{1,64}$/.test(a.icon) ? { icon: a.icon } : {}), version: a.version });
        for (const w of l.workflows) {
          const run = runOf("workflow", w.name);
          items.push({ ...at, kind: "workflow", name: w.name, ...(w.description ? { description: w.description } : {}), runs: !!w.runs, ...(run ? { run } : {}) });
        }
        for (const t of l.steps) {
          const run = runOf("step", t.type);
          items.push({ ...at, kind: "step", name: t.type, ...(t.description ? { description: t.description } : {}), ...(run ? { run } : {}) });
        }
        for (const r of l.runnable ?? []) {
          const shown = r.kind === "workflow" ? l.workflows.some((w) => w.name === r.name) : l.steps.some((t) => t.type === r.name);
          if (shown) continue;
          const { kind, name, description, ...run } = r;
          items.push({ ...at, kind, name, ...(description ? { description } : {}), run, definition: false });
        }
        for (const c of l.concepts) items.push({ ...at, kind: "concept", name: c.name, ...(c.description ? { description: c.description } : {}), ...(c.pages !== undefined ? { pages: c.pages } : {}) });
      }
      const words = q.trim();
      return words ? searchSteps(items.map((i) => ({ type: i.name, description: [i.title, i.description, i.publisher].filter(Boolean).join(" "), i })), words).map((m) => m.i) : items;
    },
    catalog: (digest) => (digest ? cards.get(digest) : currentCard()),
    async crawl(filter = {}) {
      const all = await rows();
      const picked = Object.entries(all).filter(([prefix, row]) => (!filter.key || row.key === filter.key) && (!filter.prefix || prefix === filter.prefix));
      // A live row has no key: read with the rest, never by a key's ping.
      if (!filter.key) {
        const live = Object.entries(await liveRows()).filter(([prefix]) => !filter.prefix || prefix === filter.prefix);
        await Promise.all(live.map(([prefix, row]) => crawlLive(prefix, row).catch(() => undefined)));
      }
      return (await Promise.all(picked.map(([prefix, row]) => crawlPrefix(prefix, row)))).sort((a, b) => a.prefix.localeCompare(b.prefix));
    },
    async search(q, limit = 100) {
      const hits = await hitsOf();
      const words = q.trim();
      const found = words ? searchSteps(hits.map((h) => ({ type: h.package, description: [h.description, h.publisher].filter(Boolean).join(" "), h })), words).map((m) => m.h) : hits;
      const sums = counts(false)?.summaries(now());
      return found.slice(0, Math.max(1, Math.min(limit, 500))).map((h) => ({ ...h, installs: sums?.get(h.package) ?? { total: 0, recent: 0 } }));
    },
    async package(name) {
      const prefix = name.split("/")[0]!;
      const all = await rows();
      const row = Object.hasOwn(all, prefix) ? all[prefix] : undefined;
      if (!row) return undefined;
      const down = await takedowns.of();
      if (down(row.key, name)) return undefined;
      const repo = row.repos && Object.hasOwn(row.repos, name) ? row.repos[name] : undefined;
      if (repo !== undefined) {
        const page = await readRepoPage(prefix, name);
        if (!page?.digest || !page.version || page.source !== repo || down(row.key, name, page.digest)) return undefined;
        return {
          package: name,
          publisher: prefix,
          key: row.key,
          urls: row.urls,
          ...(page.description !== undefined ? { description: page.description } : {}),
          releases: [{ version: page.version, digest: page.digest, ...(page.license ? { license: page.license } : {}), ...(page.requires ? { requires: page.requires } : {}) }],
          channels: {},
          readAt: page.checkedAt,
          ...(page.detail ? { detail: page.detail } : {}),
          ...(page.error ? { detailError: page.error } : !page.detail ? { detailError: "its repository has not been read yet" } : {}),
          source: page.source,
          ...(page.commit ? { commit: page.commit } : {}),
          ...(page.bundle ? { bundle: page.bundle } : {}),
          installs: index.installs(name),
        };
      }
      const state = await readState(prefix);
      const card = await cardOf(prefix);
      const entry = card?.packages[name];
      if (!card || !entry || !state?.accepted) return undefined;
      const release = releaseFor(card, name);
      // Hidden while the release it shows is taken down; an older one taken down leaves the page.
      if (release && down(row.key, name, release.digest)) return undefined;
      const shown = (digest: string) => !down(row.key, name, digest);
      const channels: Record<string, string> = {};
      for (const [ch, held] of Object.entries(card.channels ?? {})) if (held[name] && shown(held[name]!)) channels[ch] = held[name]!;
      const page = release ? await readPage(prefix, name) : undefined;
      const current = page && page.digest === release!.digest ? page : undefined;
      return {
        package: name,
        publisher: prefix,
        key: row.key,
        urls: row.urls,
        ...(entry.description !== undefined ? { description: entry.description } : {}),
        releases: entry.releases.filter((r) => shown(r.digest)),
        channels,
        readAt: state.accepted.at,
        ...(current?.detail ? { detail: current.detail } : {}),
        ...(current?.error ? { detailError: current.error } : !release ? { detailError: "every release is yanked" } : !current ? { detailError: "its archive has not been read yet" } : {}),
        installs: index.installs(name),
      };
    },
    async checkRepos(repos) {
      for (const [name, ref] of Object.entries(repos)) {
        try {
          await resolveRepo(name, ref);
        } catch (err) {
          throw new Error(`listing_repo_invalid: ${(err instanceof Error ? err.message : String(err)).replace(/^[a-z_]+: /, "")}`);
        }
      }
    },
    async countInstall(ping) {
      const problem = installPingProblem(ping);
      if (problem) throw new Error(`index_install_invalid: ${problem}`);
      const prefix = ping.package.split("/")[0]!;
      const all = await rows();
      const row = Object.hasOwn(all, prefix) ? all[prefix] : undefined;
      if (!row) return { counted: false, reason: `no publisher ${prefix} is listed here` };
      const repo = row.repos && Object.hasOwn(row.repos, ping.package) ? row.repos[ping.package] : undefined;
      if (repo !== undefined) {
        if (!ping.source.startsWith("git+") || !sameRepoFolder(ping.source, repo)) return { counted: false, reason: `${ping.package} is listed from ${repo}` };
      } else {
        if (!ping.source.startsWith(`pk:${row.key}/`)) return { counted: false, reason: `${ping.package} is listed under the key ${row.key}` };
        if (!(await cardOf(prefix))?.packages[ping.package]) return { counted: false, reason: `the publisher's catalog lists no ${ping.package}` };
      }
      return { counted: counts(true)!.add({ package: ping.package, box: ping.box, digest: ping.digest, source: ping.source, ...(ping.commit ? { commit: ping.commit } : {}) }, now()) };
    },
    installs(name) {
      const db = counts(false);
      return db ? db.stats(name, now()) : noInstalls();
    },
    async close() {
      closed = true;
      // The takedowns' sweep first: it deletes through the kept store, which closes next.
      await takedowns.close();
      // The kept store's sends next: one that makes a catalog current asks for a crawl, which no longer starts.
      await kept.close();
      while (inFlight.size || liveInFlight.size) await Promise.allSettled([...inFlight.values(), ...liveInFlight.values()]);
      installsDb?.close();
      installsDb = undefined;
    },
    async screenshot(name, path, digest) {
      const page = await index.package(name);
      const d = page?.detail;
      if (!d || (digest !== undefined && digest !== d.digest)) return undefined;
      if (!d.apps.some((a) => a.screenshots?.some((s) => s.path === path))) return undefined;
      const type = SCREENSHOT_TYPES[extname(path).toLowerCase()];
      const cached = type ? await deps.cache.get(d.digest) : undefined;
      if (!type || !cached) return undefined;
      try {
        return { bytes: await readFile(join(cached.dir, path)), type, digest: d.digest };
      } catch {
        return undefined;
      }
    },
    async concepts(q = "") {
      const all = [...(await conceptsOf()).values()].map(({ docs: _docs, ...c }) => c).sort((a, b) => a.name.localeCompare(b.name));
      const words = q.trim();
      return words ? searchSteps(all.map((c) => ({ type: c.name, description: c.description ?? "", c })), words).map((m) => m.c) : all;
    },
    async concept(name) {
      const all = await conceptsOf();
      const page = all.get(name);
      if (!page) return undefined;
      const brief = (c: IndexConcept) => ({ name: c.name, ...(c.description ? { description: c.description } : {}) });
      const children = [...all.values()].filter((c) => c.parents?.includes(name)).map(brief).sort((a, b) => a.name.localeCompare(b.name));
      const parents: Array<{ name: string; description?: string }> = [];
      const seen = new Set<string>([name]);
      for (let p = page.parents?.[0]; p && !seen.has(p); p = all.get(p)?.parents?.[0]) {
        seen.add(p);
        const node = all.get(p);
        parents.push(node ? brief(node) : { name: p });
      }
      const { docs, parents: _direct, ...rest } = page;
      return { ...rest, ...(docs ? { docs } : {}), children, parents };
    },
  };
  return index;
}

/** `<dataDir>/packages/catalogs/index`, the index's cards and crawl. */
export function indexDir(dataDir: string): string {
  return join(dataDir, "packages", "catalogs", "index");
}

/** The prefixes with crawl state on disk (tests). */
export async function crawledPrefixes(dir: string): Promise<string[]> {
  try {
    return (await readdir(join(dir, "crawl"))).filter((f) => f.endsWith(".json") && !f.endsWith(".catalog.json")).map((f) => f.slice(0, -".json".length)).sort();
  } catch (err: any) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
}
