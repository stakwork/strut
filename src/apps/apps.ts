/**
 * The APPS capability (plans/apps.md §1.2, §1.3, §8): what the `/apps`
 * routes and the `app/*` steps are thin over — one implementation of
 * list / get / build / publish / checkout / init over the workspace store's
 * pointers (`WorkspaceStore.publishApp`, `getApp`, `materializeAppVersion`)
 * and the version directories under `<dataDir>/apps` (files.ts). A publish
 * BUILDS first (build.ts) and a failing build publishes nothing; the files
 * land in the version's directory, `dist/` included, once the pointer is
 * written. Under the meta surface's rules (`surface: "ai"` — `app/publish`,
 * a model's door) a manifest may not grant a sealed workflow or step, nor
 * `llm`, `agent` or `exec` as direct step grants (§5.1, §9): the workflow
 * is the unit of spend, nor widen `hosts:` (plans/people-and-hosts.md §3) or
 * `grants.automations` past what the active version holds. A
 * person's `POST /apps` (`surface: "person"`) may grant anything, the
 * `peer: true` precedent — and a person may lift the
 * seal for one app and one workflow, or let it manage a workflow's
 * schedules (./grants.ts: `app/grant`, accepted as a proposal), after which
 * the meta surface's publishes may name it. Built
 * by `createStrut` into
 * `ctx.services.apps`; an embedder builds one with `createApps`.
 *
 * An app that declares graph types (`data.graph`) is checked against the
 * graph at every build and registers them at publish, before the version is
 * recorded (./graph-types.ts), on Neo4j and on a LadybugDB file alike; on
 * the filesystem workspace, which has no graph, it does not build.
 *
 * An app that declares kinds of work (`tasks:`) names the package whose
 * work they are (`worker:`, src/human-provider.ts): they are checked at
 * every build and handed to that package at publish, before the version is
 * recorded; without `taskTypes` it does not build. A page that grants a
 * `task/*` step is one written for the task store strut once kept, and
 * does not build either.
 *
 * An app's own SQLite (./data.ts, plans/apps.md §4.4): a publish applies the
 * directory's `db/*.sql` migrations to the app's database after the build
 * and before the version is recorded, so a failing one publishes nothing; a
 * preview applies them as a publish would; a build tries them on an empty
 * database in memory and reports what fails.
 *
 * A version's directory is a CACHE over its history (./objects.ts): a
 * publish records the version's sources once per file, the active version
 * and the newest few keep their directory, and an older one is restored
 * from its tree and rebuilt the first time it is read (`ensure`). Every
 * read of a version goes through `ensure`.
 *
 * One read goes nowhere near the directory: `manifestOf`, what the app
 * door asks on EVERY call a page makes (./tools.ts). It is the version's
 * manifest off the workspace's record, remembered in memory (`appManifests`)
 * and forgotten when the app's record is written (`watchAppWrites`).
 */
import { itemOrigin, strutRepository } from "../packages/origin.js";
export { strutRepository };
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppRef, StepRegistry } from "../core.js";
import { globToRegExp } from "../closure.js";
import { withLock } from "../jobs.js";
import { isSealedStep } from "../sealed.js";
import { servicesPastVisitor, servicesPastWorker } from "../step-lint.js";
import { treeHash } from "../version.js";
import { packagePrefixOf } from "../package-lookup.js";
import { newestVersion, publishedBy, versionLabelOrder, type AppListEntry, type AppRecord, type AppRelease, type AppReleaseSummary, type PublishedBy, type Upstream, type VersionSource, type WorkspaceStore } from "../workspace.js";
import type { GraphBackend } from "../graph/backend.js";
import type { PageSql } from "./page-sql.js";
import { buildApp, readBuildInfo, type BuildDeps, type BuildInfo, type BuildResult, type InstalledApp } from "./build.js";
import { copyAppDir, isEmptyDir, isPreviewLabel, listAppFiles, reservedAppName, validateAppName } from "./files.js";
import { memoryAppGrants, type AppGrant, type AppGrantKind, type AppGrantStore } from "./grants.js";
import { removeAppState } from "./state.js";
import { checkAppGraph, registerAppGraph, type RegisteredGraph } from "./graph-types.js";
import type { AppDatabases } from "./data.js";
import type { Kit, KitLocation } from "./kit.js";
import { appMoves, moveAppFiles, moveAppIds, type AppMoves } from "./moves.js";
import { moveAppState } from "./workers-app.js";
import { MANIFEST_FILE, readManifest, type AppHosts, type AppManifest } from "./manifest.js";
import { evictVersionDir, keptVersions, readTree, readTreeText, recordTree, restoreSources, type AppTree } from "./objects.js";
import { appDiff, SUMMARY_TIMEOUT_MS, type AppSummarizer } from "./summary.js";
import type { AppCallLog, AppMonitor, AppUsageBrief } from "./monitor.js";
import { lockDrift, lockProblems, takeLock, type LockDrift } from "./releases.js";

/** Strut's starter directories (`app/init { template }`): `src/apps/templates/<name>/`. */
export const TEMPLATES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "templates");
export const DEFAULT_TEMPLATE = "default";

/** Never a direct grant from a model-written manifest (§5.1): a paid or
 *  shell-shaped step runs inside a workflow the app launches. */
export const PAID_OR_SHELL_STEPS: readonly string[] = ["llm", "agent", "image", "decide", "context/memory", "context/pages", "exec", "remote/run-workflow", "remote/call", "remote/buy-credit"];

/** What `next`'s `hosts:` lets a host do that `active`'s does not: a host it
 *  does not name, a step its entry does not list (as written, globs
 *  included), `unlinked` where it has none. Only a person widens `hosts:`;
 *  a model's version may keep what the active one has, or less. */
function hostsAdded(next: AppHosts, active: AppHosts | undefined): string[] {
  const out: string[] = [];
  for (const [host, entry] of Object.entries(next)) {
    const was = active?.[host];
    if (!was) {
      out.push(`"${host}" is a host the active version does not name`);
      continue;
    }
    for (const step of entry.steps) if (!was.steps.includes(step)) out.push(`${host}: "${step}" is a step the active version does not list`);
    if (entry.unlinked && !was.unlinked) out.push(`${host}: unlinked: true, which the active version does not have`);
  }
  return out;
}

/** One app as `app/get` and `GET /apps/:name` read it: the record, the
 *  version's files and build, and what has moved since. */
export interface AppView extends Omit<AppRecord, "releases"> {
  /** The releases without their locks (`GET /apps/:name/versions` has them). */
  releases?: AppReleaseSummary[];
  /** The version's directory on this host. */
  dir: string;
  /** The directory is not there (a graph copied without its dataDir). */
  missing: boolean;
  files: string[];
  /** `dist/build.json`, or null when never built. */
  build: BuildInfo | null;
  /** The document is older than the sources — never built, the tree hash
   *  moved, or an imported kit moved (§3.4) — or the directory is missing. */
  stale: boolean;
  /** Granted workflows that no longer exist (§1.3). */
  inertGrants: string[];
  /** The app's latest client-side errors (§8): the kept
   *  `step:app/report-error` runs stamped with this app, newest first, at
   *  most `APP_ERRORS_MAX`. Absent when the capability has no run store. */
  errors?: AppError[];
  /** What visitors' pages said went wrong, yesterday and today: messages
   *  alone, and whoever opened the page wrote them (`AppMonitor.visitorErrors`).
   *  For the app's owner and an admin alone (`AppReader`); absent when there
   *  are none. */
  visitorErrors?: string[];
  /** What the app's pages cost the server (./monitor.ts): calls, failures,
   *  data by step type, and the warnings — absent without a monitor. */
  usage?: AppUsageBrief;
  /** The sealed workflows a person granted the app (./grants.ts). */
  granted: AppGrant[];
}

/** Who reads an app (`AppsCapability.get`), as the door they came by knows
 *  them: an admin of this strut server, or the person `actor` names. */
export interface AppReader {
  actor?: string;
  admin?: boolean;
}

/** A listed app, with the live version's warning count (./monitor.ts) when it has any. */
export type AppListing = AppListEntry & { warnings?: number };

/** One client-side error an app's page reported (`app/report-error`). */
export interface AppError {
  at: string;
  /** The app's version the page ran. */
  version: string;
  message: string;
  stack?: string;
  componentStack?: string;
  actor?: string;
  /** The kept run, under `step:app/report-error`. */
  runId: string;
}

/** How many of an app's errors `app/get` carries. */
export const APP_ERRORS_MAX = 50;

/** A directory read back as an app (`app/get { path }`): what it holds,
 *  its build, and whether the build is behind its sources. */
export interface AppDirView {
  /** The directory on this host. */
  dir: string;
  /** Null when `app.yaml` is missing or does not parse (`manifestErrors`). */
  manifest: AppManifest | null;
  manifestErrors?: string[];
  missing: boolean;
  files: string[];
  build: BuildInfo | null;
  /** Never built, or the sources (or an imported kit) moved since: `app/build`
   *  is due before the person sees the change. */
  stale: boolean;
  inertGrants: string[];
}

export type PublishSurface = "person" | "ai";

export interface AppPublishOptions extends PublishedBy {
  /** Who is publishing: the meta surface (`app/publish`) or a person (`POST /apps`). */
  surface: PublishSurface;
  publisher?: string;
  /** Who pays for the version's summary (./summary.ts): a run's principal
   *  (`app/publish`). Default: `actor`. */
  principal?: string;
  source?: VersionSource;
  upstream?: Upstream | null;
  reactivateKnown?: boolean;
  /** `false`: record the version without making it active (a package update
   *  landing beside a fork, plans/marketplace.md §4). */
  activate?: boolean;
  /** Known content: stamp the version that holds it with `source` and
   *  `upstream` (`PublishOptions.stamp`: a package door's apply). */
  stamp?: boolean;
}

export type AppPublishResult =
  | {
      ok: true;
      name: string;
      version: string;
      changed: boolean;
      hash: string;
      bytes: number;
      warnings: string[];
      /** The version is what people open. False while the app is HELD at a
       *  release (plans/app-releases.md §1.1): the version is a draft. */
      live: boolean;
      /** Held: the live release and its version, and what to do. */
      liveVersion?: string;
      release?: string;
      note?: string;
      /** The graph types and edges the publish registered (`data.graph`). */
      graph?: RegisteredGraph;
      /** The migrations (`db/*.sql`) the publish applied to the app's database. */
      migrations?: string[];
      /** The task types it made (turned off) or changed (`tasks:`). */
      tasks?: { created: string[]; changed: string[] };
    }
  | { ok: false; errors: string[]; warnings: string[] };

/** Where an app's `tasks:` go: the package it names (`worker:`,
 *  src/human-provider.ts). */
export interface AppTaskTypes {
  /** What is wrong with what `manifest` declares, one line each. */
  check(manifest: AppManifest, app?: string): Promise<string[]>;
  /** Make or update the types it declares, as `app`'s. */
  declare(app: string, manifest: AppManifest, by?: string): Promise<{ created: string[]; changed: string[] }>;
}

/** What `preview` hosts: the directory as built, under a label of its own. */
export interface AppPreview {
  name: string;
  /** `preview-<12 hex>`, where a version label would be. */
  version: string;
  /** The directory on this host — served as it is, `dist/` included. */
  path: string;
  hash: string;
  manifest: AppManifest;
}

export type AppPreviewResult =
  | { ok: true; name: string; version: string; hash: string; bytes: number; warnings: string[]; graph?: RegisteredGraph; migrations?: string[] }
  | { ok: false; errors: string[]; warnings: string[] };

/** How long a preview is hosted, and how many at once. */
export const PREVIEW_TTL_MS = 60 * 60_000;
export const PREVIEWS_MAX = 100;

/** An app's releases as `GET /apps/:name/versions` reads them. */
export interface AppReleases {
  /** The live release's id, or `latest` while following. */
  live: string;
  releases: AppRelease[];
  /** What the live release's lock names that has moved on since. */
  behind: LockDrift[];
}

/** What the app door needs of a version (`manifestOf`). */
export interface AppVersionManifest {
  /** The version read: the one asked for, else the live one. */
  version: string;
  manifest: AppManifest;
  /** Strut seeded the version (`source: "seed"`): what makes a `strut/` app's page first-party. */
  seeded: boolean;
  /** The package the version came from (its `upstream`, a fork's carried
   *  forward), when the app is under that package's prefix: what makes an
   *  `admin: true` app the package's own admin app (src/apps/tools.ts). */
  package?: string;
}

/** The versions `manifestOf` has read, kept until their app's record is written. */
export interface AppManifests {
  /** The version's entry (no version: the live one's): remembered, else
   *  `load`ed and remembered. A miss is never remembered. */
  read(name: string, version: string | undefined, load: () => Promise<AppVersionManifest | null>): Promise<AppVersionManifest | null>;
  /** The app's record was written: forget every version of it. */
  forget(name: string): void;
}

/**
 * A version's manifest never changes, so it is read once. What can make an
 * entry wrong all goes through the app's record: which version is live (a
 * publish, an activation, a release), a delete (the name's next publish is
 * `v1` again, with another manifest) and a stamp (a version's `source`).
 * So ANY write of the record forgets the app (`watchAppWrites`), and a load
 * that began before a write is not kept. In this process's memory: a write
 * made past the watched store (another process on the same workspace) is
 * not seen until a restart.
 */
export function appManifests(): AppManifests {
  // Per app, by version label; the live version's under "" (never a label).
  const kept = new Map<string, Map<string, AppVersionManifest>>();
  let writes = 0;
  return {
    async read(name, version = "", load) {
      const hit = kept.get(name)?.get(version);
      if (hit) return hit;
      const before = writes;
      const got = await load();
      if (got && before === writes) {
        const versions = kept.get(name) ?? new Map<string, AppVersionManifest>();
        kept.set(name, versions.set(version, got));
      }
      return got;
    },
    forget(name) {
      writes++;
      kept.delete(name);
    },
  };
}

/** The store's methods that write an app's record; each takes the app's name first. */
const APP_WRITES: ReadonlySet<string> = new Set(["publishApp", "setActiveAppVersion", "addAppRelease", "setAppLive", "deleteApp"]);

/**
 * The workspace store, telling `wrote(name)` once a write of an app's
 * record returned or threw — whoever made it (this capability, a seed, a
 * package install). Every other method, and `instanceof`, are the store's own.
 */
export function watchAppWrites(ws: WorkspaceStore, wrote: (name: string) => void): WorkspaceStore {
  return new Proxy(ws, {
    get(target, prop) {
      // The store's own `this`: a getter or a method may read its private fields.
      const v = Reflect.get(target, prop, target) as unknown;
      if (typeof v !== "function") return v;
      const fn = v as (...args: unknown[]) => unknown;
      if (typeof prop !== "string" || !APP_WRITES.has(prop)) return fn.bind(target);
      return async (...args: unknown[]) => {
        try {
          return await fn.apply(target, args);
        } finally {
          if (typeof args[0] === "string") wrote(args[0]);
        }
      };
    },
  });
}

export interface AppsCapability {
  /** Every app, each with its live version's warning count when it has any. */
  list(): Promise<AppListing[]>;
  /** One app at a version. `reader`: who it is read for, which decides
   *  `visitorErrors`; with none, they are left out. */
  get(name: string, version?: string, reader?: AppReader): Promise<AppView | null>;
  /** One version's manifest (the live one's by default), its label, and
   *  whether strut seeded it — all the app door (`step_run`) needs, on
   *  every call: off the workspace's record alone, remembered until the
   *  app's record is next written. Never the files, the build, the errors
   *  or the grants `get` reads. Null when there is no such app or version. */
  manifestOf(name: string, version?: string): Promise<AppVersionManifest | null>;
  /** Where the app comes from, which is where a change to it goes
   *  (`appOrigin`): a few words for a list's line, or undefined for an app
   *  made on this server, which is changed here. Off `manifestOf`'s
   *  remembered record. Optional: a host's own capability may not say. */
  origin?(name: string): Promise<string | undefined>;
  /** The SQL a version's page holds (./page-sql.ts), off its build; undefined
   *  when its build says nothing of it. Asked on every `sqlite/*` call of a
   *  page. Optional: a host's own capability may not say. */
  sqlOf?(name: string, version: string): Promise<PageSql | undefined>;
  /** A version's directory (the active one by default), or null. */
  versionDir(name: string, version?: string): Promise<{ path: string; version: string; hash: string } | null>;
  /** Build the directory in place (`dist/`), with the installed apps and the
   *  workspace's workflows in reach; `name` is the app's, when known. */
  build(dir: string, opts?: { name?: string; expectJourneys?: boolean }): Promise<BuildResult>;
  /** A directory read back as an app. */
  getDir(dir: string): Promise<AppDirView>;
  /** An app's latest client-side errors (§8), newest first, by name. Empty
   *  with no run store. */
  errorsOf(app: string): Promise<AppError[]>;
  /** One viewer's recent calls on an app, from the monitor's log
   *  (plans/app-calls.md; `app/calls`); empty without a monitor, null when
   *  there is no such app. */
  calls(name: string, viewer: string | undefined, q?: { since?: string; limit?: number }): Promise<AppCallLog | null>;
  /** Build, then record the version and copy the directory into place. */
  publish(dir: string, name: string, opts: AppPublishOptions): Promise<AppPublishResult>;
  /** Build under the publish's checks and HOST the directory as `name` under
   *  a preview label, recording no version: what `app/look { path }` looks
   *  at, so a fix-and-look loop publishes once, at the end. In memory, for
   *  an hour; the graph types are registered as a publish would. */
  preview(dir: string, name: string, opts: { surface: PublishSurface }): Promise<AppPreviewResult>;
  /** A preview still hosted, or null. */
  previewOf(name: string, label: string): AppPreview | null;
  /** Copy a version's directory to an empty `to`, to edit. */
  checkout(name: string, to: string, version?: string): Promise<{ path: string; version: string; hash: string }>;
  /** Scaffold an empty `to` from a template: strut's (`default`), or an installed app by name — a copy, with no upstream. */
  init(to: string, template?: string): Promise<{ path: string; template: string; files: string[] }>;
  /** PROMOTE (plans/app-releases.md §1.2): a new release of `version` with
   *  a lock taken now, made live — the app is held. A version restored from
   *  its history that no longer builds on this strut's kit is refused with
   *  the errors, as is an app strut seeds. */
  promote(name: string, version: string, opts?: { by?: string }): Promise<AppRelease>;
  /** Make an existing release live again (`rN`), or with null follow
   *  latest. A release whose lock names something gone is refused. */
  setLive(name: string, live: string | null): Promise<void>;
  /** The releases with their locks, the live one, and its drift. */
  releases(name: string): Promise<AppReleases | null>;
  /** Record every version's history that has none yet (a directory published
   *  before ./objects.ts) and drop the directories no longer kept: a boot
   *  step. A directory whose files no longer match its version is left alone. */
  compact(): Promise<{ recorded: number; evicted: number; mismatched: string[] }>;
  /** Build again each live page that is behind an installed app it imports
   *  (`stale`): at boot, where a strut release brings a new strut/views, and
   *  with `importing` once that app was published. The version stays, as a
   *  seed's does; a page that no longer builds keeps the document it has,
   *  and the versions older releases name are left alone. `stopped` ends it
   *  between pages. */
  rebuildStale(opts?: { importing?: string; stopped?: () => boolean }): Promise<{ rebuilt: string[]; failed: string[] }>;
  /** Pin the app as a tab a host shows (`AppMetadata.pinned`), or unpin it.
   *  A tab is what people use, so pinning an app that follows latest also
   *  HOLDS it at the version it shows (plans/app-releases.md, ruled
   *  2026-10-23): the release made comes back, and the builder's later
   *  publishes are drafts until a person makes one live. Unpinning leaves
   *  what is live alone. An app strut seeds is pinned without a hold. */
  pin(name: string, pinned: boolean, opts?: { by?: string }): Promise<{ release?: AppRelease }>;
  delete(name: string): Promise<boolean>;
  /** The name `name` goes by here now: another once its person published it to
   *  a team's server (./moves.ts). Every read above takes either. */
  nameOf(name: string): string;
  /** The names `name` had before: ids its saved data holds are under them. */
  namesBefore(name: string): string[];
  /** Give an app made here a new name, with all it has: its versions under
   *  the labels they had, its database, its viewers' state, the grants a
   *  person made it, and its jobs and chats. It follows latest again. The old
   *  name keeps finding it. Safe to run again: what a crash left undone is
   *  done, and what is done is left. */
  move(from: string, to: string): Promise<void>;
  /** The sealed workflows a person granted the app (./grants.ts), by name:
   *  the app need not exist yet. */
  grantsOf(name: string): Promise<AppGrant[]>;
  /** A PERSON's grant of a sealed workflow to one app — `app/grant` on an
   *  accepted proposal, or `POST /apps/:name/grants`. Refused for a workflow
   *  that is not there or not sealed (a manifest grants that itself). With
   *  `kind: "automations"`, a workflow (or a `*` glob) whose schedules the
   *  app's pages may manage: its `grants.automations` may name it. */
  grant(name: string, workflow: string, opts?: { by?: string; proposal?: string; kind?: AppGrantKind }): Promise<AppGrant>;
  /** Take a grant back; false when there was none. The app's published
   *  versions keep naming it: their calls to a sealed workflow are refused,
   *  and a model's publish may no longer add an automations entry on its
   *  strength (the active version's own entries it may keep). */
  revoke(name: string, workflow: string, kind?: AppGrantKind): Promise<boolean>;
  /** Strut's template names. */
  templates(): Promise<string[]>;
  /** The build's dependencies, for a caller that builds elsewhere. */
  buildDeps(name?: string, extra?: Pick<BuildDeps, "expectJourneys">): BuildDeps;
}

export interface AppsDeps {
  workspace: WorkspaceStore;
  /** The registry, for the sealed-step check on a meta-surface publish. */
  getRegistry?: () => StepRegistry;
  kit?: Kit | KitLocation;
  templatesDir?: string;
  now?: () => Date;
  /** The app's latest client-side errors, newest first (§8) — createStrut
   *  reads them off the run store (`appErrors`); absent, `get` carries none. */
  errors?: (app: string, max: number) => Promise<AppError[]>;
  /** The monitor `step_run` counts into (./monitor.ts): `get` carries its
   *  brief, `list` its warning count. Absent, neither. */
  monitor?: Pick<AppMonitor, "brief" | "warningCount" | "forget" | "calls" | "visitorErrors">;
  /** The graph an app's declared types are checked against and registered
   *  on (./graph-types.ts). Absent: an app that declares any does not build. */
  graph?: GraphBackend;
  /** The package an app's `tasks:` are checked against and handed to
   *  (src/human-provider.ts). Absent: an app that declares any does not build. */
  taskTypes?: AppTaskTypes;
  /** A person's grants of sealed workflows (./grants.ts). Default: in memory. */
  grants?: AppGrantStore;
  /** Where the viewers' state lives (./state.ts), dropped with the app. */
  dataDir?: string;
  /** Where apps went when they got a new name. Default: in memory. */
  moves?: AppMoves;
  /** The apps' own databases (./data.ts): a publish and a preview apply the
   *  directory's migrations to the app's, a build tries them in memory.
   *  Absent: migrations are neither applied nor tried. */
  appDb?: AppDatabases;
  /** Called by a publish once the version is built, before its migrations
   *  run: createStrut moves strut/workers' database into a package's
   *  Workers app here (./workers-app.ts). A throw fails the publish. */
  beforeMigrate?: (name: string, manifest: AppManifest, opts: AppPublishOptions) => Promise<void>;
  /** Called once a publish has recorded its version, not awaited: createStrut
   *  records the app's journeys as its claims (plans/journey-claims.md). */
  afterPublish?: (name: string) => void;
  /** What `manifestOf` remembers. Pass the one a host also hands
   *  `watchAppWrites` when something writes app records past this
   *  capability (createStrut: the seeds, a package install). Default: its own. */
  manifests?: AppManifests;
  /** Writes each new version's one-line summary after the publish
   *  (./summary.ts). Absent: none is written. Tests stub it. */
  summarize?: AppSummarizer;
  /** How long the summary may take before it is given up on. Default 20 s. */
  summaryTimeoutMs?: number;
  /** The repository a package is opened here from (src/packages/repos.ts),
   *  for `origin`. Absent: a repo's app reads as its package's. */
  repoOf?: (pkg: string) => Promise<{ url: string } | undefined>;
  /** A package a subscription keeps up to date here, with the `git+` ref it
   *  follows, for `origin`. Absent: it reads as installed. */
  followedOf?: (pkg: string) => Promise<{ ref?: string } | undefined>;
  /** Where strut's own code lives, for a seeded app's `origin`. Default:
   *  what strut's package says (`strutRepository`). */
  repository?: string;
}

/** Where an app comes from (src/packages/origin.ts `itemOrigin`): the words
 *  its line in a list carries — app/recent, app/list, app/get. */
export function appOrigin(app: Pick<AppVersionManifest, "seeded" | "package">, repo?: { url: string }, own?: string, followed?: { ref?: string }): string | undefined {
  return itemOrigin(app, repo, own, followed);
}


const isDir = async (p: string) => {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
};

const exists = async (p: string) => {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
};

export function createApps(deps: AppsDeps): AppsCapability {
  const manifests = deps.manifests ?? appManifests();
  // Every write this capability makes of an app's record forgets the app.
  const workspace = watchAppWrites(deps.workspace, manifests.forget);
  const grants = deps.grants ?? memoryAppGrants();
  const moves = deps.moves ?? appMoves();
  /** Why nothing is published under a name whose app has another now. */
  const movedAway = (name: string) => (moves.now(name) === name ? undefined : `${name} is ${moves.now(name)} now, since it was published: change it there (app/checkout ${moves.now(name)}) and publish it under that name`);

  /** The new version's one-line summary, in the background: the diff of its
   *  files against the version before it goes to the summarizer, and what
   *  comes back is written onto the version. Failure or a timeout leaves it
   *  empty — never the publish's problem. */
  const summarize = async (name: string, version: string, manifest: AppManifest, dir: string, payer: { actor?: string; principal?: string }): Promise<void> => {
    if (!deps.summarize) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      const rec = await workspace.getApp(name);
      const before = Object.keys(rec?.versions ?? {}).sort(versionLabelOrder).filter((v) => versionLabelOrder(v, version) < 0).at(-1);
      const next = await readTree(dir);
      let diff: string | undefined;
      if (before && next) {
        const prevDir = (await workspace.materializeAppVersion(name, before)).path;
        const prev = await readTree(prevDir);
        if (prev) {
          const texts = async (d: string, t: AppTree, other: AppTree) => {
            const out: Record<string, string | null> = {};
            for (const [rel, sha] of Object.entries(t.files)) if (other.files[rel] !== sha) out[rel] = await readTreeText(d, sha);
            return out;
          };
          // Only the files that differ are read; the rest are equal by hash.
          const [a, b] = [await texts(prevDir, prev, next), await texts(dir, next, prev)];
          diff = appDiff(a, b);
        }
      }
      const line = await Promise.race([
        deps.summarize({ name, version, manifest, ...(diff !== undefined ? { diff } : {}), ...(payer.actor ? { actor: payer.actor } : {}), ...(payer.principal ? { principal: payer.principal } : {}) }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), deps.summaryTimeoutMs ?? SUMMARY_TIMEOUT_MS); }),
      ]);
      if (line) await deps.workspace.setAppVersionSummary(name, version, line);
    } catch (err) {
      console.warn(`[apps] summary for ${name}@${version} not generated: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  };
  const templatesDir = deps.templatesDir ?? TEMPLATES_DIR;

  /**
   * A version's directory, there to be read: as it is when kept, else
   * restored from its tree and rebuilt (a build that fails leaves the
   * sources without `dist/`, which `get` reports and `setActive` refuses).
   * Absent with no tree to restore from (a graph copied without its
   * dataDir): `missing`. One restore per directory at a time.
   */
  const ensure = async (name: string, version: string): Promise<{ path: string; hash: string }> => {
    const at = await workspace.materializeAppVersion(name, version);
    if (await isDir(at.path)) return at;
    return withLock(`app-version:${at.path}`, async () => {
      if (await isDir(at.path)) return at;
      const tree = await readTree(at.path);
      if (!tree || tree.hash !== at.hash) return at;
      const tmp = join(dirname(at.path), `.restore-${version}-${process.pid}-${Date.now()}`);
      try {
        await restoreSources(at.path, tree, tmp);
        const built = await buildApp(tmp, buildDeps(name)).catch((err: unknown) => ({ ok: false as const, errors: [err instanceof Error ? err.message : String(err)] }));
        if (!built.ok) console.warn(`[apps] ${name}@${version} was restored but does not build on this kit: ${built.errors.join("; ")}`);
        await rename(tmp, at.path);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
      return at;
    });
  };

  /** Each version's directory, off one read of the app: they are siblings
   *  (`appVersionDir`), so none is asked for by itself. */
  const versionPaths = async (name: string, rec: AppRecord): Promise<(version: string) => string> => {
    const folder = dirname((await workspace.materializeAppVersion(name, rec.version)).path);
    return (version) => join(folder, version);
  };

  /** Drop the directories of the versions no longer kept (their trees stay). */
  const evict = async (name: string, rec?: AppRecord | null): Promise<number> => {
    rec ??= await workspace.getApp(name);
    if (!rec) return 0;
    // A version a release names keeps its directory: a rebuild would take
    // today's kit and imports, and a rollback serves the bytes that were live.
    const kept = new Set([...keptVersions(Object.keys(rec.versions), rec.active), ...(rec.releases ?? []).map((r) => r.version)]);
    let n = 0;
    const pathOf = await versionPaths(name, rec);
    for (const [v, { hash }] of Object.entries(rec.versions)) {
      if (kept.has(v)) continue;
      const path = pathOf(v);
      if (!(await isDir(path))) continue;
      if (await withLock(`app-version:${path}`, () => evictVersionDir(path, hash))) n++;
    }
    return n;
  };

  /** A version about to be made live: restored from its history and built
   *  on this strut's kit if it has to be; one that no longer builds is
   *  refused rather than made live with no page. */
  const buildable = async (name: string, version: string): Promise<void> => {
    if (!(await workspace.getApp(name, version).catch(() => null))) return;
    const { path } = await ensure(name, version);
    if ((await isDir(path)) && !(await exists(join(path, "dist", "index.html")))) {
      const built = await buildApp(path, buildDeps(name));
      if (!built.ok) throw new Error(`${name}@${version} does not build on this strut server's kit: ${built.errors.join("; ")}`);
    }
  };

  const resolveApp = async (named: string, version?: string): Promise<InstalledApp | null> => {
    const name = moves.now(named);
    const rec = await workspace.getApp(name, version);
    if (!rec) {
      if (version && (await workspace.getApp(name))) throw new Error(`the installed app ${name} has no version ${version}`);
      return null;
    }
    const { path } = await ensure(name, rec.version);
    return { name, version: rec.version, dir: path, hash: rec.hash };
  };

  const buildDeps = (name?: string, extra: Pick<BuildDeps, "expectJourneys"> = {}): BuildDeps => ({
    ...extra,
    ...(deps.kit ? { kit: deps.kit } : {}),
    ...(name ? { name } : {}),
    resolveApp,
    installedApps: async () => (await workspace.listApps()).map((a) => a.name),
    workflowExists: async (wf) => !!(await workspace.getWorkflowMetadata(wf).catch(() => null)),
    ...(deps.now ? { now: deps.now } : {}),
  });

  /** The upstream of a package's WORKER step: `worker: true` on its
   *  definition and named in its package's `provides.worker`, which a
   *  signed-in visitor's call runs with the package's own reach
   *  (src/apps/tools.ts `packageWorker`). */
  const workerUpstream = async (type: string, registry: StepRegistry) => {
    if (registry[type]?.worker !== true) return undefined;
    const meta = await workspace.getStepMetadata(type).catch(() => null);
    const up = meta?.versions[meta.active]?.upstream;
    return up?.provides?.worker?.includes(type) ? up : undefined;
  };

  /** A WARNING for each custom step the app grants that reaches a service a
   *  visitor's call never carries (src/step-lint.ts `servicesPastVisitor`):
   *  a member's page runs it, a public page's — every worker's — fails. A
   *  package's worker step is warned only for what even a worker's call
   *  lacks (`servicesPastWorker`). */
  const pastVisitor = async (manifest: AppManifest): Promise<string[]> => {
    const registry = deps.getRegistry?.() ?? {};
    const types = new Set<string>();
    for (const g of manifest.grants.steps) {
      const re = g.includes("*") ? globToRegExp(g) : null;
      for (const t of re ? Object.keys(registry).filter((k) => re.test(k)) : [g]) types.add(t);
    }
    const out: string[] = [];
    for (const type of types) {
      const src = await workspace.getStepSource(type).catch(() => null);
      if (src?.origin !== "custom") continue;
      const worker = await workerUpstream(type, registry);
      const past = worker ? servicesPastWorker(src.code, worker) : servicesPastVisitor(src.code);
      if (!past.length) continue;
      const uses = past.map((s) => `ctx.services.${s}`).join(", ");
      if (worker) {
        out.push(`grants.steps: "${type}" uses ${uses}, which a worker's call never carries — it fails for every worker`);
        continue;
      }
      out.push(
        `grants.steps: "${type}" uses ${uses}, which a visitor's call never carries — ` +
          `a member's page runs it, but on a public page it fails for every visitor, each worker who signs in through Peel included. ` +
          `Keep what the page lists in rows of a type the app declares (data.graph) or in useAppState, and do shell, file or ` +
          `app-database work in a workflow the app grants and launches (the App Concept, "Signed-in visitors")`,
      );
    }
    return out;
  };

  /** What a build checks of the manifest: the graph types (./graph-types.ts),
   *  the kinds of work it declares (src/human-provider.ts), a grant of a
   *  step of the task store strut once kept, and the granted steps a visitor
   *  cannot run (`pastVisitor`). */
  const manifestCheck = async (manifest: AppManifest, name?: string) => {
    const graph = await checkAppGraph(manifest, deps.graph, name);
    const tasks = !Object.keys(manifest.tasks ?? {}).length
      ? []
      : deps.taskTypes
        ? await deps.taskTypes.check(manifest, name)
        : [`${MANIFEST_FILE}: tasks: this strut server hands no kinds of work to a package, so an app here declares none`];
    // A worker's page calls its package's worker steps: `task/*` were the
    // steps of a task store strut no longer keeps.
    const old = manifest.grants.steps.filter((t) => t.startsWith("task/"));
    const gone = old.length
      ? [
          `${MANIFEST_FILE}: grants.steps: ${old.join(", ")} ${old.length === 1 ? "is" : "are"} not ${old.length === 1 ? "a step" : "steps"} here — work by people is a package's: name it (worker: <publisher>/<name>) and grant its steps (<publisher>/<name>/${old[0]!.slice("task/".length)})`,
        ]
      : [];
    return { errors: [...graph.errors, ...tasks, ...gone], warnings: [...graph.warnings, ...(await pastVisitor(manifest))] };
  };

  /** The check a build of `dir` runs; nothing when its manifest does not
   *  parse — the build reports that. */
  const dirCheck = async (dir: string, name?: string) => {
    const read = await readManifest(dir);
    return read.ok ? manifestCheck(read.manifest, name) : { errors: [], warnings: [] };
  };

  /** What a model-written manifest may not grant (§5.1, §9) — a sealed
   *  workflow a person granted `name` aside (./grants.ts). */
  const refusedGrants = async (manifest: AppManifest, name: string): Promise<string[]> => {
    const out: string[] = [];
    // What the active version holds no model wrote: a person (or strut's
    // seed, or a package install) did. Read once, when a rule below needs it.
    let activeManifest: Promise<AppManifest | undefined> | undefined;
    const activeOf = () => (activeManifest ??= workspace.getApp(name).then((r) => r?.manifest, () => undefined));
    // Which host may call the app's tools, as whom, is a person's call (as
    // `peer:` on a workflow): plans/people-and-hosts.md §3. A model's
    // version keeps what the active version has, or less.
    if (manifest.hosts && Object.keys(manifest.hosts).length) {
      const active = (await activeOf())?.hosts;
      const added = hostsAdded(manifest.hosts, active);
      if (added.length) {
        out.push(
          `hosts: only a person lets a host call an app's tools (plans/people-and-hosts.md §3) — ` +
            (active && Object.keys(active).length ? `${added.join("; ")}. Keep the active version's hosts: as it is, or less` : `drop the key`),
        );
      }
    }
    const registry = deps.getRegistry?.() ?? {};
    for (const g of manifest.grants.steps) {
      const glob = g.includes("*");
      const re = glob ? globToRegExp(g) : null;
      const paid = glob ? PAID_OR_SHELL_STEPS.find((t) => re!.test(t)) : PAID_OR_SHELL_STEPS.includes(g) ? g : undefined;
      if (paid) {
        out.push(`grants.steps: "${g}" ${glob ? `reaches "${paid}", ` : "is "}a paid or shell-shaped step (llm, agent, exec) — the workflow is the unit of spend: put it in a workflow and grant that (plans/apps.md §5.1)`);
        continue;
      }
      const sealed = isSealedStep(g, registry) ? g : glob ? Object.keys(registry).find((t) => re!.test(t) && isSealedStep(t, registry)) : undefined;
      if (sealed) out.push(`grants.steps: "${g}" ${sealed === g ? "is" : `reaches "${sealed}",`} sealed — a person may grant it (POST /apps); the meta surface may not (plans/apps.md §9)`);
    }
    // Managing schedules as the viewer is a person's grant, like a host (above):
    // a model's version names what the active version names (a glob covering
    // a narrower entry), or what a person granted the app (./grants.ts, kind
    // `automations`: `app/grant { automations }` on their yes). Anything more
    // waits for that grant.
    if (manifest.grants.automations.length) {
      const granted = (await grants.list(name)).filter((g) => g.kind === "automations").map((g) => g.workflow);
      const approved = [...((await activeOf())?.grants.automations ?? []), ...granted].map(globToRegExp);
      const added = manifest.grants.automations.filter((w) => !approved.some((re) => re.test(w)));
      if (added.length) {
        const list = added.map((w) => JSON.stringify(w)).join(", ");
        out.push(
          `grants.automations: ${list} — only a person lets an app manage a workflow's schedules (they run unattended, as its owner), and neither the active version of ${name} nor a person's grant covers ${added.length === 1 ? "it" : "them"}. ` +
            `Ask for it with app/grant { name: "${name}", automations: [${list}] }: a person approves it on a card (where you hold no app/grant, say in your reply that ${name} needs it: the assistant asks). Once approved, publish again`,
        );
      }
    }
    for (const wf of manifest.grants.workflows) {
      const flow = await workspace.getWorkflow(wf).catch(() => null);
      if (!flow?.sealed || (await grants.has(name, wf))) continue;
      out.push(
        `grants.workflows: "${wf}" is a sealed workflow — only a person may grant it to an app: say in your reply that ${name} needs "${wf}" granted (the assistant proposes app/grant { name: "${name}", workflow: "${wf}" }, a person approves it), then publish again`,
      );
    }
    return out;
  };

  const previews = new Map<string, AppPreview & { at: number }>();
  const nowMs = () => (deps.now ? deps.now() : new Date()).getTime();
  const previewOf: AppsCapability["previewOf"] = (name, label) => {
    const p = previews.get(label);
    if (!p || p.name !== name) return null;
    if (nowMs() - p.at > PREVIEW_TTL_MS) {
      previews.delete(label);
      return null;
    }
    const { at: _at, ...preview } = p;
    return preview;
  };

  const versionDir: AppsCapability["versionDir"] = async (name, version) => {
    if (version && isPreviewLabel(version)) {
      const p = previewOf(name, version);
      return p ? { path: p.path, version: p.version, hash: p.hash } : null;
    }
    const rec = await workspace.getApp(name, version);
    if (!rec) return null;
    const { path } = await ensure(name, rec.version);
    return { path, version: rec.version, hash: rec.hash };
  };

  // Where a version's build was last read: a version's directory does not
  // move, and one no longer kept is made and built again (`versionDir`).
  const builtAt = new Map<string, string>();
  const sqlOf = async (name: string, version: string): Promise<PageSql | undefined> => {
    const key = `${name}@${version}`;
    const at = builtAt.get(key);
    const build = at ? await readBuildInfo(at) : null;
    if (build) return build.sql;
    const dir = await versionDir(name, version).catch(() => null);
    if (!dir) return undefined;
    if (!isPreviewLabel(version)) builtAt.set(key, dir.path);
    return (await readBuildInfo(dir.path))?.sql;
  };

  /** Has an imported kit moved since the build (§3.4)? */
  const importMoved = async (imp: BuildInfo["imports"][number]): Promise<boolean> => {
    const now = await workspace.getApp(imp.name, imp.pinned ? imp.version : undefined).catch(() => null);
    return !now || now.hash !== imp.hash;
  };

  /** The document is behind the directory: never built, the tree moved, or
   *  an imported kit did. */
  const isStale = async (dir: string, build: BuildInfo | null): Promise<boolean> => {
    if (!build) return true;
    if (build.hash !== (await treeHash(dir))) return true;
    for (const imp of build.imports) if (await importMoved(imp)) return true;
    return false;
  };

  const inert = async (manifest: AppManifest): Promise<string[]> => {
    const out: string[] = [];
    for (const wf of new Set([...manifest.grants.workflows, ...manifest.grants.automations.filter((g) => !g.includes("*"))])) {
      if (!(await workspace.getWorkflowMetadata(wf).catch(() => null))) out.push(wf);
    }
    return out;
  };

  const promote: AppsCapability["promote"] = async (name, version, opts) => {
    const rec = await workspace.getApp(name, version);
    if (!rec) throw new Error((await workspace.getApp(name)) ? `Version "${version}" not found for app "${name}"` : `App "${name}" not found`);
    // A seed always matches its source (strut/views): every boot makes the
    // committed tree active again, so a hold would not hold.
    if (rec.versions[rec.active]?.source === "seed") throw new Error(`${name} is seeded by strut and always runs its committed version — it cannot be held`);
    await buildable(name, version);
    const lock = await takeLock(rec.manifest, workspace, name);
    const release = await workspace.addAppRelease(name, { version, lock, ...(opts?.by ? { by: opts.by } : {}) });
    await evict(name);
    return release;
  };

  const errorsOf = async (app: string) => (deps.errors ? await deps.errors(app, APP_ERRORS_MAX).catch(() => []) : []);
  // Strut's own repository, read once: what a seeded app's line names.
  const ownRepository = deps.repository ?? strutRepository();

  const manifestOf: AppsCapability["manifestOf"] = (name, version) =>
    manifests.read(name, version, async () => {
      const rec = await workspace.getApp(name, version);
      if (!rec) return null;
      const pkg = rec.upstream?.package;
      return {
        version: rec.version,
        manifest: rec.manifest,
        seeded: rec.versions[rec.version]?.source === "seed",
        // An item is its package's only under its prefix (src/packages/installed.ts).
        ...(pkg && packagePrefixOf(name) === pkg ? { package: pkg } : {}),
      };
    });

  const capability: AppsCapability = {
    async list() {
      const listed = await workspace.listApps();
      const monitor = deps.monitor;
      if (!monitor) return listed;
      return listed.map((a) => {
        const warnings = monitor.warningCount(a.name, a.activeVersion);
        return warnings ? { ...a, warnings } : a;
      });
    },

    async get(name, version, reader) {
      const rec = await workspace.getApp(name, version);
      if (!rec) return null;
      const { path } = await ensure(name, rec.version);
      const missing = !(await isDir(path));
      const files = missing ? [] : await listAppFiles(path);
      const build = missing ? null : await readBuildInfo(path);
      const stale = missing || (await isStale(path, build));
      const inertGrants = await inert(rec.manifest);
      const errors = deps.errors ? await errorsOf(name) : undefined;
      const theirs = reader?.admin === true || (!!reader?.actor && reader.actor === rec.owner);
      const visitorErrors = (theirs && deps.monitor?.visitorErrors(name)) || [];
      const { releases, ...record } = rec;
      return {
        ...record,
        ...(releases ? { releases: releases.map(({ lock: _lock, ...r }) => r) } : {}),
        dir: path,
        missing,
        files,
        build,
        stale,
        inertGrants,
        ...(errors ? { errors } : {}),
        ...(visitorErrors.length ? { visitorErrors } : {}),
        ...(deps.monitor ? { usage: deps.monitor.brief(name) } : {}),
        granted: await grants.list(name),
      };
    },

    manifestOf,
    sqlOf,

    async origin(name) {
      const app = await manifestOf(name);
      if (!app) return undefined;
      const repo = app.package && !app.seeded ? await deps.repoOf?.(app.package).catch(() => undefined) : undefined;
      const followed = app.package && !app.seeded && !repo ? await deps.followedOf?.(app.package).catch(() => undefined) : undefined;
      return appOrigin(app, repo, ownRepository, followed);
    },

    versionDir,

    async build(dir, opts) {
      const check = await dirCheck(dir, opts?.name);
      if (check.errors.length) return { ok: false, errors: check.errors, warnings: check.warnings };
      // The migrations on an empty database in memory: one that does not
      // apply is the build's error, before the publish meets it.
      const tried = deps.appDb ? await deps.appDb.check(dir) : null;
      if (tried && !tried.ok) return { ok: false, errors: tried.errors, warnings: check.warnings };
      const built = await buildApp(dir, buildDeps(opts?.name, opts?.expectJourneys ? { expectJourneys: true } : {}));
      return check.warnings.length ? { ...built, warnings: [...check.warnings, ...built.warnings] } : built;
    },

    async getDir(dir) {
      const missing = !(await isDir(dir));
      const read = missing ? null : await readManifest(dir);
      const manifest = read?.ok ? read.manifest : null;
      const build = missing ? null : await readBuildInfo(dir);
      return {
        dir,
        manifest,
        ...(read && !read.ok ? { manifestErrors: read.errors } : {}),
        missing,
        files: missing ? [] : await listAppFiles(dir),
        build,
        stale: missing || (await isStale(dir, build)),
        inertGrants: manifest ? await inert(manifest) : [],
      };
    },

    errorsOf,

    async calls(name, viewer, q) {
      if (!(await workspace.getApp(name))) return null;
      return deps.monitor ? deps.monitor.calls(name, viewer, q) : { app: name, calls: [] };
    },

    async publish(dir, name, opts) {
      validateAppName(name);
      const reserved = reservedAppName(name, opts.source) ?? movedAway(name);
      if (reserved) return { ok: false, errors: [reserved], warnings: [] };
      const read = await readManifest(dir);
      if (!read.ok) return { ok: false, errors: read.errors, warnings: [] };
      if (opts.surface === "ai") {
        const refused = await refusedGrants(read.manifest, name);
        if (refused.length) return { ok: false, errors: refused, warnings: [] };
      }
      const check = await manifestCheck(read.manifest, name);
      if (check.errors.length) return { ok: false, errors: check.errors, warnings: check.warnings };
      // An app an agent publishes ships with journeys: none is a warning, never a refusal.
      const built = await buildApp(dir, buildDeps(name, opts.surface === "ai" ? { expectJourneys: true } : {}));
      if (!built.ok) return { ...built, warnings: [...check.warnings, ...built.warnings] };
      // The tables before the version (§4.4): a migration that fails rolls
      // back and publishes nothing; the ones before it stay applied.
      await deps.beforeMigrate?.(name, built.manifest, opts);
      const migrated = deps.appDb ? await deps.appDb.migrate(name, dir) : null;
      if (migrated && !migrated.ok) return { ok: false, errors: migrated.errors, warnings: [...check.warnings, ...built.warnings, ...migrated.warnings] };
      // The types before the version: a version is never live without them.
      const graph = deps.graph && built.manifest.data?.graph ? await registerAppGraph(built.manifest, deps.graph, name) : undefined;
      // So are the task types it answers — but not from a version put
      // beside the active one (a package update beside a fork).
      let tasks: { created: string[]; changed: string[] } | undefined;
      if (deps.taskTypes && opts.activate !== false && Object.keys(built.manifest.tasks ?? {}).length) {
        try {
          tasks = await deps.taskTypes.declare(name, built.manifest, opts.actor);
        } catch (err) {
          return { ok: false, errors: [`${MANIFEST_FILE}: tasks: ${err instanceof Error ? err.message : String(err)}`], warnings: [...check.warnings, ...built.warnings, ...(migrated?.warnings ?? [])] };
        }
      }
      const publisher = opts.publisher ?? (opts.surface === "ai" ? "ai" : undefined);
      const r = await workspace.publishApp(name, built.hash, built.manifest, {
        ...(publisher !== undefined ? { publisher } : {}),
        ...(opts.source ? { source: opts.source } : {}),
        ...publishedBy(opts),
        ...(opts.upstream !== undefined ? { upstream: opts.upstream } : {}),
        ...(opts.reactivateKnown !== undefined ? { reactivateKnown: opts.reactivateKnown } : {}),
        ...(opts.activate !== undefined ? { activate: opts.activate } : {}),
        ...(opts.stamp ? { stamp: true } : {}),
      });
      const { path } = await workspace.materializeAppVersion(name, r.version);
      // The directory as built, `dist/` included — the same bytes on a
      // rebuild of a known version (§1.3). Publishing from the version's own
      // directory copies nothing. Its sources go into the history, and the
      // directories no longer kept go.
      await withLock(`app-version:${path}`, async () => {
        if (resolve(dir) !== resolve(path)) await copyAppDir(dir, path, { dist: true });
        await recordTree(path, built.hash);
      });
      await evict(name);
      deps.afterPublish?.(name);
      if (r.changed && opts.source !== "seed") {
        const principal = opts.principal ?? opts.actor;
        void summarize(name, r.version, built.manifest, path, { ...(opts.actor ? { actor: opts.actor } : {}), ...(principal ? { principal } : {}) });
      }
      // A person's publish of a manifest naming a sealed workflow IS their
      // grant of it (./grants.ts): recorded, so the pages may launch it.
      if (opts.surface === "person") {
        for (const wf of built.manifest.grants.workflows) {
          if (await grants.has(name, wf)) continue;
          if ((await workspace.getWorkflow(wf).catch(() => null))?.sealed) {
            await grants.add(name, { workflow: wf, at: (deps.now ? deps.now() : new Date()).toISOString(), ...(opts.actor ? { by: opts.actor } : {}) });
          }
        }
      }
      const rec = await workspace.getApp(name);
      const held = rec?.live && rec.active !== r.version ? rec : null;
      return {
        ok: true,
        name,
        version: r.version,
        changed: r.changed,
        hash: built.hash,
        bytes: built.bytes,
        warnings: [
          ...check.warnings,
          ...built.warnings,
          ...(migrated?.warnings ?? []),
          ...(tasks?.created.length
            ? [`tasks: ${tasks.created.join(", ")} made ${built.manifest.worker ? `in ${built.manifest.worker}` : "turned off"} — an admin turns ${tasks.created.length === 1 ? "it" : "each"} on in ${built.manifest.worker ? "that package's admin page" : "the Workers app"}`]
            : []),
        ],
        live: !held,
        ...(graph && (graph.types.length || graph.edges.length) ? { graph } : {}),
        ...(migrated?.applied.length ? { migrations: migrated.applied } : {}),
        ...(tasks && (tasks.created.length || tasks.changed.length) ? { tasks } : {}),
        ...(held
          ? {
              liveVersion: held.active,
              release: held.live,
              note: `${name} is held at ${held.active} (release ${held.live}): ${r.version} is a draft. Hand it over with its version — { kind: "app", app: "${name}", version: "${r.version}" } — and a person makes it live.`,
            }
          : {}),
      };
    },

    async preview(dir, name, opts) {
      validateAppName(name);
      const reserved = reservedAppName(name) ?? movedAway(name);
      if (reserved) return { ok: false, errors: [reserved], warnings: [] };
      const read = await readManifest(dir);
      if (!read.ok) return { ok: false, errors: read.errors, warnings: [] };
      if (opts.surface === "ai") {
        const refused = await refusedGrants(read.manifest, name);
        if (refused.length) return { ok: false, errors: refused, warnings: [] };
      }
      const check = await manifestCheck(read.manifest, name);
      if (check.errors.length) return { ok: false, errors: check.errors, warnings: check.warnings };
      const built = await buildApp(dir, buildDeps(name));
      if (!built.ok) return { ...built, warnings: [...check.warnings, ...built.warnings] };
      // As a publish does: the page's queries need its tables, and its
      // writes the types it declares.
      const migrated = deps.appDb ? await deps.appDb.migrate(name, dir) : null;
      if (migrated && !migrated.ok) return { ok: false, errors: migrated.errors, warnings: [...check.warnings, ...built.warnings, ...migrated.warnings] };
      const graph = deps.graph && built.manifest.data?.graph ? await registerAppGraph(built.manifest, deps.graph, name) : undefined;
      const now = nowMs();
      for (const [label, p] of previews) if (now - p.at > PREVIEW_TTL_MS) previews.delete(label);
      while (previews.size >= PREVIEWS_MAX) previews.delete(previews.keys().next().value!);
      const version = `preview-${randomBytes(6).toString("hex")}`;
      previews.set(version, { name, version, path: resolve(dir), hash: built.hash, manifest: built.manifest, at: now });
      return {
        ok: true,
        name,
        version,
        hash: built.hash,
        bytes: built.bytes,
        warnings: [...check.warnings, ...built.warnings, ...(migrated?.warnings ?? [])],
        ...(graph && (graph.types.length || graph.edges.length) ? { graph } : {}),
        ...(migrated?.applied.length ? { migrations: migrated.applied } : {}),
      };
    },

    previewOf,

    async checkout(name, to, version) {
      const at = await versionDir(name, version);
      if (!at) throw new Error(version ? `App "${name}" has no version ${version}` : `App "${name}" not found`);
      if (!(await isDir(at.path))) throw new Error(`the files of ${name}@${at.version} are not on this host (${at.path})`);
      if (!(await isEmptyDir(to))) throw new Error(`"${to}" exists and is not empty — app/checkout writes into a new or empty directory`);
      await copyAppDir(at.path, to, { dist: true });
      return { path: to, version: at.version, hash: at.hash };
    },

    async init(to, template = DEFAULT_TEMPLATE) {
      if (!(await isEmptyDir(to))) throw new Error(`"${to}" exists and is not empty — app/init writes into a new or empty directory`);
      const own = !template.includes("/") && !template.includes("..") ? join(templatesDir, template) : null;
      if (own && (await isDir(own))) {
        await copyAppDir(own, to, { dist: false });
      } else {
        const at = await versionDir(template).catch(() => null);
        if (!at) {
          const names = await this.templates();
          throw new Error(`no template "${template}" — strut's templates: ${names.join(", ")}; or the name of an installed app (app/list)`);
        }
        if (!(await isDir(at.path))) throw new Error(`the files of ${template}@${at.version} are not on this host (${at.path})`);
        await copyAppDir(at.path, to, { dist: false });
      }
      return { path: to, template, files: await listAppFiles(to) };
    },

    promote,

    async setLive(name, live) {
      const rec = await workspace.getApp(name);
      if (!rec) throw new Error(`App "${name}" not found`);
      if (live === null) {
        await buildable(name, newestVersion(Object.keys(rec.versions)));
      } else {
        const r = rec.releases?.find((x) => x.id === live);
        if (!r) throw new Error(`Release "${live}" not found for app "${name}"`);
        const gone = await lockProblems(r.lock, workspace);
        if (gone.length) throw new Error(`${name} ${live} cannot be made live again: ${gone.join("; ")}`);
        await buildable(name, r.version);
      }
      await workspace.setAppLive(name, live);
      await evict(name);
    },

    async releases(name) {
      const rec = await workspace.getApp(name);
      if (!rec) return null;
      const live = rec.live ? rec.releases?.find((r) => r.id === rec.live) : undefined;
      return { live: rec.live ?? "latest", releases: rec.releases ?? [], behind: live ? await lockDrift(live.lock, workspace) : [] };
    },

    async compact() {
      let recorded = 0;
      let evicted = 0;
      const mismatched: string[] = [];
      for (const { name } of await workspace.listApps()) {
        const rec = await workspace.getApp(name).catch(() => null);
        if (!rec) continue;
        const pathOf = await versionPaths(name, rec);
        for (const [v, info] of Object.entries(rec.versions)) {
          const path = pathOf(v);
          if ((await readTree(path))?.hash === info.hash || !(await isDir(path))) continue;
          const tree = await withLock(`app-version:${path}`, () => recordTree(path, info.hash));
          if (tree.hash === info.hash) recorded++;
          else mismatched.push(`${name}@${v}`);
        }
        evicted += await evict(name, rec);
      }
      return { recorded, evicted, mismatched };
    },

    async rebuildStale({ importing, stopped } = {}) {
      const rebuilt: string[] = [];
      const failed: string[] = [];
      const again = async (name: string, version: string): Promise<void> => {
        const at = await workspace.materializeAppVersion(name, version).catch(() => null);
        if (!at) return; // deleted since it was listed
        await withLock(`app-version:${at.path}`, async () => {
          // No build: a folder no longer kept, made and built when it is next read (`ensure`).
          const build = await readBuildInfo(at.path);
          if (!build || (importing && !build.imports.some((i) => i.name === importing))) return;
          const now = await Promise.all(build.imports.map((i) => workspace.getApp(i.name, i.pinned ? i.version : undefined).catch(() => null)));
          // One that is gone leaves nothing to build the page with.
          if (now.some((a) => !a) || now.every((a, i) => a!.hash === build.imports[i]!.hash)) return;
          const tmp = join(dirname(at.path), `.rebuild-${version}-${process.pid}-${Date.now()}`);
          try {
            await copyAppDir(at.path, tmp, { dist: false });
            const built = await buildApp(tmp, buildDeps(name));
            if (!built.ok) throw new Error(built.errors.join("; "));
            if (built.hash !== at.hash) throw new Error("its files no longer match the version");
            await rename(join(at.path, "dist"), join(tmp, ".was"));
            await rename(join(tmp, "dist"), join(at.path, "dist"));
            rebuilt.push(`${name}@${version}`);
          } finally {
            await rm(tmp, { recursive: true, force: true });
          }
        });
      };
      for (const { name, activeVersion } of await workspace.listApps()) {
        if (stopped?.()) break;
        await again(name, activeVersion).catch((err) => failed.push(`${name}@${activeVersion}: ${err instanceof Error ? err.message : String(err)}`));
      }
      return { rebuilt, failed };
    },

    async pin(name, pinned, opts) {
      // The hold first: a version that no longer builds pins nothing.
      const rec = pinned ? await workspace.getApp(name) : null;
      const release = rec && !rec.live && rec.versions[rec.active]?.source !== "seed" ? await promote(name, rec.active, opts) : undefined;
      await workspace.setAppPinned(name, pinned);
      return release ? { release } : {};
    },
    async delete(name) {
      const removed = await workspace.deleteApp(name);
      if (removed) deps.monitor?.forget(name);
      await grants.removeAll(name);
      if (deps.dataDir) await removeAppState(deps.dataDir, name);
      await moves.forget(name);
      return removed;
    },

    nameOf: moves.now,
    namesBefore: moves.was,

    async move(from, to) {
      validateAppName(from);
      validateAppName(to);
      const rec = await workspace.getApp(from);
      if (!rec) throw new Error(`App "${from}" not found`);
      // On file first: from here on the old name finds the new, and a crash
      // part way is taken up again at the next boot.
      await moves.add(from, to);
      await moveAppFiles((await workspace.materializeAppVersion(from, rec.active)).path, from, to);
      // The versions as they were made, oldest first, so each keeps its label.
      for (const v of Object.keys(rec.versions).sort(versionLabelOrder)) {
        const { createdAt, hash, summary, publisher, upstream, source, ...by } = rec.versions[v]!;
        const manifest = (await workspace.getApp(from, v))!.manifest;
        await workspace.publishApp(to, hash, manifest, {
          publishedAt: createdAt,
          ...publishedBy(by),
          ...(source ? { source } : {}),
          ...(publisher !== undefined ? { publisher } : {}),
          upstream: upstream ?? null,
          ...(rec.owner ? { owner: rec.owner } : {}),
        });
        if (summary) await workspace.setAppVersionSummary(to, v, summary);
      }
      const now = await workspace.getApp(to);
      if (now && now.active !== rec.active) await workspace.setActiveAppVersion(to, rec.active);
      if (rec.pinned) await workspace.setAppPinned(to, true);
      await deps.appDb?.move(from, to);
      if (deps.dataDir) {
        await moveAppState(deps.dataDir, from, to);
        await moveAppIds(deps.dataDir, from, to, (await workspace.listApps()).map((a) => a.name).filter((n) => n.startsWith(`${from}/`)));
      }
      for (const g of await grants.list(from)) await grants.add(to, g);
      await workspace.deleteApp(from);
      deps.monitor?.forget(from);
      await grants.removeAll(from);
      deps.afterPublish?.(to);
    },

    grantsOf: (name) => grants.list(name),

    async grant(name, workflow, opts) {
      validateAppName(name);
      const automations = opts?.kind === "automations";
      if (!automations) {
        const flow = await workspace.getWorkflow(workflow).catch(() => null);
        if (!flow) throw new Error(`no workflow "${workflow}" on this strut server`);
        if (!flow.sealed) throw new Error(`"${workflow}" is not sealed: an app's manifest grants it in grants.workflows, no person's grant needed`);
      }
      return grants.add(name, {
        workflow,
        ...(automations ? { kind: "automations" as const } : {}),
        at: (deps.now ? deps.now() : new Date()).toISOString(),
        ...(opts?.by ? { by: opts.by } : {}),
        ...(opts?.proposal ? { proposal: opts.proposal } : {}),
      });
    },

    revoke: (name, workflow, kind) => grants.remove(name, workflow, kind),

    async templates() {
      const { readdir } = await import("node:fs/promises");
      try {
        return (await readdir(templatesDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
      } catch {
        return [];
      }
    },

    buildDeps,
  };

  // An app is read by either of its names: the one it goes by, and one it had
  // before it was published to a team (./moves.ts).
  const byEither = <A extends unknown[], R>(fn: (name: string, ...rest: A) => R) => (name: string, ...rest: A): R => fn(moves.now(name), ...rest);
  return {
    ...capability,
    get: byEither(capability.get),
    manifestOf: byEither(capability.manifestOf),
    ...(capability.origin ? { origin: byEither(capability.origin) } : {}),
    versionDir: byEither(capability.versionDir),
    errorsOf: byEither(capability.errorsOf),
    calls: byEither(capability.calls),
    checkout: byEither(capability.checkout),
    promote: byEither(capability.promote),
    setLive: byEither(capability.setLive),
    releases: byEither(capability.releases),
    pin: byEither(capability.pin),
    delete: byEither(capability.delete),
    grantsOf: byEither(capability.grantsOf),
    grant: byEither(capability.grant),
    revoke: byEither(capability.revoke),
  };
}

/**
 * An app's latest client-side errors off the run store (§8): the kept
 * `step:app/report-error` runs whose summary carries the app, by name —
 * newest first: what
 * `createApps({ errors })` is given on the standard server. One summary
 * read per kept run, newest first, stopping at `max` hits or `scanned`
 * runs.
 */
export async function appErrors(
  store: { listRuns(key: string): Promise<string[]>; getRunSummary(key: string, runId: string): Promise<{ startedAt: string; output?: unknown; actor?: string; app?: AppRef } | null> },
  app: string,
  max = APP_ERRORS_MAX,
  scanned = 1000,
): Promise<AppError[]> {
  const key = "step:app/report-error";
  const out: AppError[] = [];
  const ids = (await store.listRuns(key).catch(() => [])).slice(0, scanned);
  for (const runId of ids) {
    if (out.length >= max) break;
    const s = await store.getRunSummary(key, runId).catch(() => null);
    if (s?.app?.name !== app) continue;
    // The report rides on the step's output (a summary keeps the run's
    // input, never a step's config).
    const report = (s.output ?? {}) as { message?: unknown; stack?: unknown; componentStack?: unknown };
    out.push({
      at: s.startedAt,
      version: s.app.version,
      message: typeof report.message === "string" ? report.message : "",
      ...(typeof report.stack === "string" ? { stack: report.stack } : {}),
      ...(typeof report.componentStack === "string" ? { componentStack: report.componentStack } : {}),
      ...(s.actor ? { actor: s.actor } : {}),
      runId,
    });
  }
  return out;
}
