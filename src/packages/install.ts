/**
 * INSTALL and UNINSTALL (plans/marketplace.md §3): a package — and every
 * package it requires — into this workspace as ordinary steps, workflows,
 * apps and Concepts, each version stamped with its `upstream`. There is no
 * package store: what is installed is a fold over those stamps (installed.ts).
 *
 * An install is ALL OR NOTHING. Every name and every file of every package
 * in the set is checked before the first write — the prefix rule, a local
 * item under the prefix, a Concept under someone else's stamp, the step
 * types a workflow names, and each app BUILT against this strut's kit (the
 * kit is the installing strut's, so the build is the compatibility check)
 * — and a write that still fails (a step that does not load, a Concept the
 * graph refuses) takes back what this install wrote. An app is published
 * through the apps capability, so an app's publish does at install what it
 * does anywhere. Missing secrets, binaries and runtimes are REPORTED, not
 * refused: the deployment provides them.
 *
 * Two DOORS write a package. A person's (`install`, `POST /packages/install`)
 * installs it, and installs the same digest again as what is missing from
 * it (a deleted item comes back; a fork stays as it is); another digest is
 * an UPDATE, which a person's door refuses until it asks first (§4, §8).
 * The operator's distro (`distro`, §12, §12.1) applies a release with no
 * ask — its publish was the accept — and is the door that updates, item by
 * item (§4's table): an item whose active version the package wrote is
 * FAST-FORWARDED to the release's (STAMPED the release's in place when its
 * content is the release's already, so a release that changes only its
 * strut.yaml is what reads as installed); a fork gets the release's version BESIDE
 * it, the fork staying active; an item the release no longer ships is
 * RETIRED when untouched and kept when forked; an edited Concept is left as
 * it is. A package the distro wrote is the distro's: a person's door
 * refuses to write or remove it. A REPO's door (`repo`, ./repos.ts,
 * app-repos.md §3) applies a commit of a git checkout this strut works on:
 * the commit is the truth, since the workspace's edits were committed into
 * it first — every item is made what the commit holds (a fork too, its edit
 * in the commit), a version whose content is the commit's already is
 * STAMPED with it in place (no new version: it is no longer a fork), what
 * the commit no longer holds is retired, and a page made here under a
 * page's name is taken as the package's.
 *
 * GRAPH TYPES (`graph/`, ./graph-types.ts) are checked with everything
 * else and registered before the first other write, parents first, so a
 * workflow's first run finds them. They are add-only and the graph's: no
 * take-back and no uninstall removes one.
 *
 * Every step the install makes active is LOADED before the first write,
 * beside the helpers as they will be (§12 step 6), so an update is not
 * written and then taken back: no store deletes one version. What still
 * fails after a write is taken back by re-pointing an updated item at the
 * version that was active, and deleting a new one.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AppsCapability } from "../apps/apps.js";
import { buildApp, type BuildDeps as AppBuildDeps } from "../apps/build.js";
import { copyAppDir, FIRST_PARTY_PREFIX, isFirstPartyName } from "../apps/files.js";
import { readManifest } from "../apps/manifest.js";
import type { ClaimsAuthoring } from "../claims-authoring.js";
import type { ClaimSet, PageClaim } from "../claims-schemas.js";
import { walkSteps } from "../closure.js";
import { conceptEdited, declaredAttributes, findConcepts, parseConceptFile, retireConcepts, seedConcepts, type ConceptFile } from "../concept-seed.js";
import { secretFor, type SecretsCapability, type ShellCapability } from "../capabilities.js";
import type { Step, StepRegistry } from "../core.js";
import { hasTemplates } from "../expr.js";
import type { GraphBackend } from "../graph/backend.js";
import type { SubjectRef } from "../graph/claims.js";
import type { NodeSchema } from "../graph/schema-resolver.js";
import { isSealedStep, sealedStepPatterns } from "../sealed.js";
import { formatStepLint, lintStepSource } from "../step-lint.js";
import { baseType } from "../step-ref.js";
import { stepFileType, stepLoadError, type StepSources } from "../steps/registry.js";
import { contentHash, treeHash } from "../version.js";
import { assertValidWorkflowYaml, ensureEsmScope, publishedBy, readClaimsBlock, type PublishedBy, type Upstream, type VersionSource } from "../workspace.js";
import { loadYaml } from "../yaml.js";
import { fileRefPath, resolvePackage, type CachedPackage } from "./cache.js";
import { gitHostOfRef } from "./git-source.js";
import { elsewhere, notePlaces, placeOf, readPlaces, type Followed } from "./places.js";
import { FORGE_STEPS, gitHostProblems, STRUT_GIT_HOSTS, type GitSecretOf } from "../git-hosts.js";
import { humanProviderProblems } from "../human-provider.js";
import { MANIFEST_FILE, readableSecrets, strutGrants, type DeclaredImage, type PackageItem } from "./format.js";
import { strutGrantProblem } from "../job-seed.js";
import type { InstallProgress } from "./progress.js";
import { checkPackageTypes, checkPrivateDomains, packageTypeStamps, registerPackageTypes, stampPackageTypes, type CheckedTypes } from "./graph-types.js";
import {
  conceptHash,
  conceptPrefix,
  hasValue,
  holdsItsOwn,
  lackedTools,
  listInstalledPackages,
  packageConcepts,
  pathLookup,
  type InstalledDeps,
  type InstalledItem,
  type InstalledPackage,
  type PackageDoor,
} from "./installed.js";
import { packagePrefixOf, stepInPackage } from "../package-lookup.js";

export type { PackageDoor } from "./installed.js";

export interface PackageDeps extends InstalledDeps {
  /** A FRESH registry: rebuilt from the workspace, package steps fenced.
   *  The install loads the steps it published through it. */
  getRegistry(): Promise<StepRegistry>;
  /** Where each step of the registry `getRegistry` last returned came from
   *  (core, lib, custom): which are strut's own, for a `job:` that names
   *  strut's steps. Without it the install grants none of strut's. */
  stepSources?(): StepSources;
  /** The registry `getRegistry` returns already holds the steps of every
   *  package installed here (a journey's copy, which runs the server's own
   *  steps, src/journeys/copy.ts): a package's step found in it is that
   *  package's, never one strut ships. */
  registryHoldsPackages?: boolean;
  /** The claims layer; without one a package's claims are skipped, said. */
  claims?: ClaimsAuthoring | null;
  /** Fires `run_when: publish` checks, as any publish does. */
  verifyPublish?(subject: SubjectRef): Promise<unknown>;
  /** Records the claims and cases a package's pages carry, by the package
   *  (`trials.seed`, src/trials.ts): what was not recorded, a line each.
   *  Without it a page's claims are skipped, said. */
  pageClaims?(pages: ReadonlyArray<{ name: string; claims: PageClaim[] }>, speaker: string): Promise<string[]>;
  /** Records a package's claim sets (`claims/<path>.yaml`): their claims, by
   *  the package, sealed when they say so, and their cases (`trials.claimSets`,
   *  src/trials.ts). What the package said about another's workflow that its
   *  sets no longer carry is retired, so none (an uninstall) retires it all.
   *  What was not recorded, a line each. Without it the sets are skipped, said. */
  claimSets?(sets: readonly ClaimSet[], speaker: string): Promise<string[]>;
  /** The deployment's secrets, to report what `requires.secrets` lacks. */
  secrets?: SecretsCapability;
  /** PATH as the server's children see it, for `requires.binaries`. */
  path?: string;
  /** Of these images, the names that do not answer on strut's network
   *  (src/packages/images.ts), for `requires.images`; without it, every one. */
  imagesMissing?: (images: readonly DeclaredImage[]) => Promise<string[]>;
  /** The sealed namespaces (`STRUT_SEALED` + the defaults). */
  sealed?: readonly string[];
  /** Builds and publishes an app; without it a package with an app is refused. */
  apps?: AppsCapability;
  /** What a `pk:` resolve fetches with (tests). */
  fetch?: typeof fetch;
  /** What a `git+` resolve runs git with (default: a local shell). */
  shell?: ShellCapability;
  /** Where a `git+` resolve keeps its bare caches (`<dataDir>/repos/`);
   *  default the package cache's parent. */
  dataDir?: string;
  /** Which secret serves a `git+` ref's host (src/git-hosts.ts): the box's
   *  map; default strut's own. */
  gitSecret?: GitSecretOf;
  /** A person's own machine (`STRUT_GIT_LOCAL`): with no token for the
   *  repository's host, git keeps this machine's own credentials. */
  gitLocal?: boolean;
}

/** What happened to one item: `installed` new here; `present` already here
 *  as the package has it; `modified` here and forked (or a Concept edited),
 *  left as it is; `updated` fast-forwarded to the release; `diverged` the
 *  release's version recorded beside a fork, which stays active; `retired`
 *  dropped by the release and removed; `kept` dropped by the release and
 *  kept, with the reason; `stamped` its active version recorded as the
 *  repo's commit (the repo's door: a fork committed is no longer one), or
 *  as the distro's release whose content it has already. */
export type InstallItemStatus = "installed" | "present" | "modified" | "updated" | "diverged" | "retired" | "kept" | "stamped";

export interface PackageInstallReport {
  package: string;
  version: string;
  digest: string;
  source: { ref: string; url?: string };
  /** The commit a `git+` ref resolved. */
  commit?: string;
  /** `installed`: this call wrote something; `updated`: it moved the
   *  package from another digest (`from`); `present`: it was all here. */
  status: "installed" | "updated" | "present";
  /** The release it was at before an update. */
  from?: { version?: string; digest?: string };
  items: Array<{
    kind: PackageItem["kind"];
    name: string;
    status: InstallItemStatus;
    version?: string;
    reason?: string;
    /** A team's package (`InstallOptions.team`): the release changed this
     *  item, which was edited here, and its version went in over the edit.
     *  `version`: the edit, still in the item's version list (a Concept
     *  page has none: its edit is in the workspace history). */
    setAside?: { version?: string };
    /** A team's package: the release changed this item and the edit here
     *  was kept, because it is locked. A push of it replaces that change. */
    behind?: true;
  }>;
}

/** With the run that installs and its job (`publishedFrom`), an accepted
 *  proposal's: recorded on every version written. `actor` owns the new
 *  workflows. */
export interface InstallOptions extends PublishedBy {
  /** The digest `ref` must resolve to. */
  digest?: string;
  /** A `pk:` ref's catalog URL (src/packages/pk.ts). */
  url?: string;
  /** The commit a `git+` ref's `digest` was read at, by a caller that
   *  resolved it already (serve mode): recorded as it is when the cache
   *  holds the digest, so nothing is fetched twice. */
  commit?: string;
  /** Who writes it (`install` unless said): the distro's door applies a
   *  release with no ask and updates (§12). Code only: no route takes it. */
  door?: PackageDoor;
  /** The package `ref` must hold: a name an index resolved to a `git+`
   *  repository (`IndexRow.repos`), where the package is whatever its
   *  `strut.yaml` says. Anything else is refused before a write. */
  named?: string;
  /** The repo door only: what was made here under the package's prefix —
   *  a workflow, step or app, and a Concept page (no stamp) under one of the
   *  package's page names — is taken as the package's: Create repo's open,
   *  where it is what the package was built from. A repo already opened here
   *  takes them anyway (its author added them); a first Open refuses them,
   *  as a person's door does. */
  adoptLocal?: boolean;
  /** The repo door only: MOVE TO A REPO (./repos.ts `adopt`). The package
   *  is installed here by a person's door, at the content the commit holds,
   *  and the repo door takes it over in place, with no uninstall: what is as
   *  the commit has it is stamped with it; a fork stays active with the
   *  commit's version recorded beside it, and anything made here under the
   *  prefix stays as it is: each reads as the repo's pending edit, which the
   *  first Commit pushes. */
  takeOver?: boolean;
  /** The distro's door only: the set is a TEAM's (a subscription to a
   *  peer's `main`, which this strut's people push to; plans/
   *  private-registry.md §3, src/packages/pushes.ts). Three rules bend:
   *   - what is here with the release's content IS the release's: an edit,
   *     or a workflow, step or app made here under the prefix, is stamped
   *     with it in place, so it takes the next release;
   *   - a release that CHANGES an item edited here wins: its version is
   *     made active and the edit is SET ASIDE, kept in the item's version
   *     list (a Concept page's in the workspace history) and reported on
   *     the item (`setAside`). Not when the item is `locked` (kept, and
   *     reported `behind`), nor when the release is one this strut pushed
   *     (`own`, by digest): the edits here were made on top of it;
   *   - what was made here under the prefix that the release does not ship
   *     stays as it is: the next push carries it.
   *  `locked` names items as `kind:name`. */
  team?: TeamInstall;
  /** A subscription's: where its packages come from. One that would replace
   *  a package from somewhere else is refused before a write, `package_held`
   *  (./places.ts). Absent: the ref asked for is noted as the place. */
  from?: Followed;
  /** A workflow with a run in flight: one the release drops refuses the update. */
  busy?(workflow: string): boolean;
  /** Drops a retired workflow's schedules. */
  forget?(workflow: string): Promise<void>;
  /** Told as the install goes: each phase, and how far a long one is
   *  (src/packages/progress.ts). */
  progress?(p: InstallProgress): void;
}

export interface InstallResult {
  /** The package asked for (the last of `packages`) and its digest. */
  package: string;
  digest: string;
  /** Every package of the set, requirements first. */
  packages: PackageInstallReport[];
  /** What the packages need that this deployment does not provide.
   *  `images`: the names of `requires.images` that do not answer. */
  missing: { secrets: string[]; binaries: string[]; runtimes: string[]; images: string[] };
  warnings: string[];
}

export interface TeamInstall {
  own: string[];
  locked: string[];
}

/** One package of the set an install resolves. */
interface Member {
  info: CachedPackage;
  source: { ref: string; url?: string };
  /** The publisher key a `pk:` ref resolved. */
  key?: string;
  /** The commit a `git+` ref resolved. */
  commit?: string;
  /** Where a relative `file:` ref of its requirements resolves from. */
  base?: string;
}

const conflict = (msg: string) => new Error(`package_conflict: ${msg}`);
/** A package opened here as a git repo, which another door may not write. */
export const repoOwned = (pkg: string) =>
  new Error(`package_repo_owned: ${pkg} is opened here as a git repo, which changes it through its commits alone — Pull brings in the repo's changes; to install it from elsewhere, close the repo (Packages → Repos) and uninstall it first`);
const isHelper = (item: PackageItem) => item.kind === "step" && !!item.helper;

/** Install the package at `ref` (pinned to `digest` when given), and first
 *  every package it requires — through the distro's door, updating it and
 *  them (the module comment). */
export async function installPackage(deps: PackageDeps, ref: string, opts: InstallOptions = {}): Promise<InstallResult> {
  const { digest, url, commit, named, ...rest } = opts;
  return installPackages(deps, [{ ref, ...(digest ? { digest } : {}), ...(url ? { url } : {}), ...(commit ? { commit } : {}), ...(named ? { named } : {}) }], rest);
}

/** One package an install is asked for. */
export interface PackageRef {
  ref: string;
  digest?: string;
  url?: string;
  /** The commit a `git+` ref's `digest` was read at (`InstallOptions.commit`). */
  commit?: string;
  /** The package it must hold (`InstallOptions.named`). */
  named?: string;
}

/** Install several packages as ONE install — all or nothing, every name of
 *  every package checked before the first write — each with what it
 *  requires, requirements first: a channel's release applied as a whole
 *  (§12.1). The result names the last package as the one asked for. */
export async function installPackages(deps: PackageDeps, refs: PackageRef[], opts: Omit<InstallOptions, "digest" | "url" | "commit" | "named"> = {}): Promise<InstallResult> {
  if (!refs.length) throw new Error("package_source_invalid: nothing to install");
  const door = opts.door ?? "install";
  opts.progress?.({ phase: "resolving" });
  const before = new Map((await listInstalledPackages(deps)).map((p) => [p.package, p]));
  const members = await resolveSet(deps, refs, before, door, opts.actor);
  if (opts.from) {
    const places = await readPlaces(deps.cache.root);
    for (const m of members) {
      const here = before.get(m.info.manifest.package);
      const by = here && elsewhere(here, m.info.digest, places, opts.from);
      if (by) throw new Error(`package_held: this release needs a different ${here.package} than the one here, which came from ${by}`);
    }
  }
  const registry = await deps.getRegistry();
  // The apps are copied out of the cache to build (a build writes `dist/`),
  // and the steps to a trial directory to load.
  const scratch = join(deps.cache.root, ".install", randomBytes(8).toString("hex"));
  try {
    const result = await installSet(deps, members, registry, before, scratch, { ...opts, door });
    await notePlaces(deps.cache.root, members.map((m) => m.info.manifest.package), opts.from ?? { place: placeOf(refs[0]!.ref), by: refs[0]!.ref });
    return result;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** An item's key in the install's maps: its kind and its name. A name alone is not one item — a package may ship a
 *  workflow and an app of one name (`canvas` the workflow, `canvas` the app), and each has its own plan. */
const keyOf = (item: { kind: string; name: string }): string => `${item.kind}:${item.name}`;

/** A workflow, step or app the release ships, and what the install does with it. */
type ItemPlan =
  | { action: "new" }
  /** Here as the release has it; `modified`: a fork a person's door leaves alone. */
  | { action: "present" | "modified" }
  /** The package wrote the active version: the release's becomes active.
   *  `aside`: a team's package, over an edit the release changed. */
  | { action: "update"; previous: string; aside?: true }
  /** A fork: the release's version is recorded beside it, not made active.
   *  `behind`: a team's package, a locked edit the release changed. */
  | { action: "diverge"; behind?: true }
  /** The repo's door: the commit's content is active already, recorded
   *  otherwise (a fork, an older commit) — stamped with the commit in place. */
  | { action: "stamp" };

/** A workflow, step or app the install writes: a new one (taken back by
 *  deleting it), or an update (by re-pointing it at `previous`). */
interface Wrote {
  kind: "workflow" | "step" | "app";
  name: string;
  previous?: string;
}

async function installSet(
  deps: PackageDeps,
  members: Member[],
  registry: StepRegistry,
  before: Map<string, InstalledPackage>,
  scratch: string,
  opts: InstallOptions & { door: PackageDoor },
): Promise<InstallResult> {
  const tell = (p: InstallProgress) => opts.progress?.(p);
  tell({ phase: "checking", package: members.at(-1)!.info.manifest.package });
  const team = opts.door === "distro" ? opts.team : undefined;
  const checked = await checkSet(deps, members, registry, before, scratch, opts.door, { adoptLocal: !!opts.adoptLocal, takeOver: !!opts.takeOver, ...(team ? { team } : {}) });
  const retiring = retirements(checked, members, opts.door, !!opts.takeOver);
  const busy = retiring.filter((i) => i.go && i.item.kind === "workflow" && opts.busy?.(i.item.name));
  if (busy.length) throw new Error(`package_busy: ${busy.map((i) => i.item.name).join(", ")} has a run in flight, and the release no longer ships it — cancel it first`);

  /** When this release went in: on every version it writes or stamps. */
  const at = new Date().toISOString();
  const upstreamOf = (m: Member, item: Pick<PackageItem, "kind" | "name">): Upstream => {
    const graphTypes = m.info.items
      .filter((i) => i.kind === "type")
      .map((i) => i.name)
      .sort();
    return {
      ...(m.key ? { key: m.key } : {}),
      ...(m.commit ? { commit: m.commit } : {}),
      package: m.info.manifest.package,
      version: m.info.manifest.version,
      digest: m.info.digest,
      source: m.source,
      secrets: readableSecrets(m.info.manifest),
      ...(m.info.manifest.requires?.optional?.length ? { optional: m.info.manifest.requires.optional } : {}),
      ...(m.info.manifest.requires?.git ? { git: true as const } : {}),
      ...(m.info.manifest.requires?.pay ? { pay: true as const } : {}),
      ...(m.info.manifest.requires?.invites ? { invites: true as const } : {}),
      ...(m.info.manifest.requires?.sphinx ? { sphinx: true as const } : {}),
      ...(m.info.manifest.requires?.peers ? { peers: true as const } : {}),
      // What it provides, its forge steps by their full types (format.ts `gitHosts`).
      // And the steps that answer `human`, the same way (format.ts `human`).
      ...(m.info.manifest.provides ? { provides: { ...m.info.manifest.provides, ...(m.info.gitHosts ? { git: m.info.gitHosts } : {}), ...(m.info.human ? { human: m.info.human } : {}), ...(m.info.workerSteps ? { worker: m.info.workerSteps } : {}), ...(m.info.journey ? { journey: m.info.journey } : {}), ...(m.info.cleanup ? { cleanup: m.info.cleanup } : {}) } } : {}),
      // The graph domains it keeps to itself (format.ts `private.domains`).
      ...(m.info.manifest.private ? { privateDomains: m.info.manifest.private.domains } : {}),
      // What a group call records onto, its app by its full name (format.ts `calls`).
      ...(m.info.calls ? { calls: m.info.calls } : {}),
      // A workflow's run cap (`maxRunCostUsd:`), on its own version.
      ...(item.kind === "workflow" && m.info.maxRunCostUsd?.[item.name] !== undefined ? { maxRunCostUsd: m.info.maxRunCostUsd[item.name] } : {}),
      // The package's declared `graph/*.yaml` types (node/add-claim & node/verify fence).
      ...(graphTypes.length ? { graphTypes } : {}),
      at,
    };
  };
  const publish = { source: opts.door, ...publishedBy(opts) };
  const reports = new Map(members.map((m) => [m.info.manifest.package, [] as PackageInstallReport["items"]]));
  const wrote: Wrote[] = [];
  const conceptsWritten = new Map<string, Array<{ name: string; file: string }>>(); // package → the pages it wrote
  const pagesClaims = new Map<string, Array<{ name: string; claims: PageClaim[] }>>(); // package → its pages' claims blocks
  const { warnings } = checked;
  /** What a publish of an item records, and how it is written. */
  const options = (m: Member, plan: ItemPlan, item: Pick<PackageItem, "kind" | "name">) => ({
    ...publish,
    upstream: upstreamOf(m, item),
    ...(plan.action === "diverge" ? { activate: false } : {}),
    // A known version is stamped the release's, with its time: an older
    // release's content made active again (a branch or channel moved back,
    // a repo's older commit), or recorded beside a fork. The installed fold
    // reads that time once a fork is active (installed.ts).
    stamp: true,
  });
  /** Report an item, and remember a write the install would take back. */
  const done = (m: Member, kind: Wrote["kind"], name: string, plan: ItemPlan, version?: string) => {
    if (plan.action === "new") wrote.push({ kind, name });
    if (plan.action === "update") wrote.push({ kind, name, previous: plan.previous });
    const status: InstallItemStatus =
      plan.action === "new" ? "installed" : plan.action === "update" ? "updated" : plan.action === "diverge" ? "diverged" : plan.action === "stamp" ? "stamped" : plan.action;
    reports.get(m.info.manifest.package)!.push({
      kind,
      name,
      status,
      ...(version && plan.action !== "present" && plan.action !== "modified" ? { version } : {}),
      ...(plan.action === "update" && plan.aside ? { setAside: { version: plan.previous } } : {}),
      ...(plan.action === "diverge" && plan.behind ? { behind: true as const } : {}),
    });
  };
  const writes = (plan: ItemPlan) => plan.action !== "present" && plan.action !== "modified" && plan.action !== "stamp";
  /** The versions stamped in place, once everything else is in: a stamp is
   *  not taken back, so it waits for the writes that could fail. */
  const stamps: Array<{ m: Member; item: PackageItem }> = [];

  // Graph types before anything that writes them. Add-only, so nothing to take back.
  if (checked.types.types.length) {
    tell({ phase: "types", total: checked.types.types.length });
    const status = await registerPackageTypes(deps.graph!, checked.types);
    for (const [pkg, names] of checked.types.byPackage) {
      for (const name of names) reports.get(pkg)!.push({ kind: "type", name, status: status.get(name) ?? "present" });
    }
  }

  try {
    /** A phase over every package's items of one kind, counted: told as
     *  each item begins, with how many are done. */
    const counted = (phase: "steps" | "workflows", kind: PackageItem["kind"]) => {
      const total = members.reduce((n, m) => n + m.info.items.filter((i) => i.kind === kind).length, 0);
      let done = 0;
      return (m: Member) => tell({ phase, package: m.info.manifest.package, done: done++, total });
    };
    // Steps first, every package's, so one registry rebuild loads them all.
    const stepDone = counted("steps", "step");
    for (const m of members) {
      for (const item of m.info.items.filter((i) => i.kind === "step")) {
        stepDone(m);
        const plan = checked.plan.get(keyOf(item))!;
        if (plan.action === "stamp") stamps.push({ m, item });
        if (!writes(plan)) {
          if (plan.action !== "stamp") done(m, "step", item.name, plan);
          continue;
        }
        const code = await readFile(join(m.info.dir, item.path), "utf-8");
        const { version } = await deps.workspace.publishStep(item.name, code, undefined, undefined, options(m, plan, item));
        done(m, "step", item.name, plan, version);
      }
    }
    // The trial load found nothing; this is the registry as it now is.
    const loaded = await deps.getRegistry();
    for (const w of wrote) {
      if (w.name.split("/").pop()!.startsWith("_")) continue;
      const def = loaded[w.name];
      if (def?.type === w.name) continue;
      const why = def
        ? `its defineStep says type "${def.type}" — a step's type is its path, ${w.name}`
        : ((await stepLoadError(join(await deps.workspace.materializeCustomSteps(), `${w.name}.ts`))) ?? "it did not load into the registry");
      throw new Error(`bad_package: the step ${w.name} — ${why}`);
    }
    const workflowDone = counted("workflows", "workflow");
    for (const m of members) {
      for (const item of m.info.items.filter((i) => i.kind === "workflow")) {
        workflowDone(m);
        const plan = checked.plan.get(keyOf(item))!;
        if (plan.action === "stamp") stamps.push({ m, item });
        if (!writes(plan)) {
          if (plan.action !== "stamp") done(m, "workflow", item.name, plan);
          continue;
        }
        const text = await readFile(join(m.info.dir, item.path), "utf-8");
        const head = loadYaml(text) as { description?: unknown; category?: unknown } | null;
        // The category the package's workflows may be found by (a planner's
        // `category:` query): set with a version the package makes active,
        // never on a fork beside which the release is only recorded.
        const category = typeof head?.category === "string" && head.category && plan.action !== "diverge" ? head.category : undefined;
        const { version } = await deps.workspace.publishWorkflowByContent(
          item.name,
          text,
          typeof head?.description === "string" ? head.description : undefined,
          category,
          undefined,
          options(m, plan, item),
        );
        if (plan.action === "new" && opts.actor) await deps.workspace.setWorkflowOwner(item.name, opts.actor);
        done(m, "workflow", item.name, plan, version);
      }
    }
    // Apps, an app after the apps of the set it imports: its build finds
    // them published. A person's publish, as installing is a person's act.
    for (const m of members) {
      for (const item of m.info.items.filter((i) => i.kind === "app")) {
        const plan = checked.plan.get(keyOf(item))!;
        if (plan.action === "stamp") stamps.push({ m, item });
        else if (!writes(plan)) done(m, "app", item.name, plan);
      }
    }
    for (const [i, app] of checked.apps.entries()) {
      tell({ phase: "apps", package: app.member.info.manifest.package, done: i, total: checked.apps.length });
      const plan = checked.plan.get(keyOf({ kind: "app", name: app.name }))!;
      const r = await deps.apps!.publish(app.dir, app.name, { surface: "person", ...options(app.member, plan, { kind: "app", name: app.name }) });
      if (!r.ok) throw new Error(`bad_package: the app ${app.name} — ${r.errors.join("; ")}`);
      // What its publish warns of is the install's to say: a db/*.sql that
      // changed since it was applied never runs again (src/apps/data.ts).
      for (const w of r.warnings) warnings.push(`the app ${app.name}: ${w}`);
      done(app.member, "app", app.name, plan, r.version);
    }
    // Concepts, through the seeder: a set per package, stamped `pkg/<package>/`.
    if (checked.conceptsOn) {
      for (const m of members) {
        if (!m.info.items.some((i) => i.kind === "concept")) continue;
        const pkg = m.info.manifest.package;
        const here = before.get(pkg);
        const update = (opts.door === "distro" || opts.door === "repo") && !!here;
        // An update leaves a page edited here out of the set: the seeder
        // writes a page whose file changed over any edit. So is a page whose
        // edit cannot be told (its old file is not in the cache). Not a
        // repo's: its commit holds the edits, so the file wins — but for a
        // repo taking a package over, whose edits are not in it yet.
        const edited = new Set(update && (opts.door === "distro" || opts.takeOver) ? here!.items.filter((i) => i.kind === "concept" && i.modified !== false).map((i) => i.name) : []);
        const shipped = m.info.items.filter((i) => i.kind === "concept");
        // A team's package (`InstallOptions.team`): a page edited here that
        // has the release's text is the release's, and one whose file the
        // release changed is set aside, the release's written over it (the
        // workspace history keeps the edit). Not a locked page, and none in
        // a release this strut pushed.
        const own = !!team?.own.includes(m.info.digest);
        const aside = new Set<string>();
        const behind = new Set<string>();
        if (team && edited.size) {
          const schema = await deps.graph!.schemas.schema("Concept");
          const now = new Map((await packageConcepts(deps.graph, pkg)).map((c) => [c.name, c.props]));
          const prev = here!.digest ? await deps.cache.get(here!.digest).catch(() => undefined) : undefined;
          for (const i of shipped.filter((x) => edited.has(x.name))) {
            const text = await readFile(join(m.info.dir, i.path), "utf-8");
            const file = parseConceptFile(i.path.slice("concepts/".length), text, conceptPrefix(pkg));
            const props = now.get(i.name);
            if (props && !conceptEdited(props, schema ? { ...file, attributes: declaredAttributes(schema, file.attributes).kept } : file)) {
              edited.delete(i.name);
              continue;
            }
            if (own) continue;
            const was = prev?.items.find((x) => x.kind === "concept" && x.name === i.name);
            if (was && (await readFile(join(prev!.dir, was.path), "utf-8").catch(() => undefined)) === text) continue;
            if (team.locked.includes(keyOf(i))) behind.add(i.name);
            else {
              edited.delete(i.name);
              aside.add(i.name);
            }
          }
        }
        let dir = join(m.info.dir, "concepts");
        if (shipped.some((i) => edited.has(i.name))) {
          dir = join(scratch, "concepts", ...pkg.split("/"));
          await mkdir(dir, { recursive: true });
          for (const i of shipped) if (!edited.has(i.name)) await writeFile(join(dir, i.path.slice("concepts/".length)), await readFile(join(m.info.dir, i.path)));
        }
        for (const i of shipped) if (edited.has(i.name)) reports.get(pkg)!.push({ kind: "concept", name: i.name, status: "modified", ...(behind.has(i.name) ? { behind: true as const } : {}) });
        const outcomes = shipped.every((i) => edited.has(i.name))
          ? []
          : await seedConcepts(deps.graph, [{ dir, prefix: conceptPrefix(pkg), keepEdited: true, ...((opts.door === "repo" && (opts.adoptLocal || here?.door === "repo")) || own ? { adopt: true } : {}) }], {
              progress: (p) => tell({ phase: p.phase === "pages" ? "concepts" : "concept-tree", package: pkg, done: p.done, total: p.total }),
            });
        const written: Array<{ name: string; file: string }> = [];
        conceptsWritten.set(pkg, written);
        // Each page the seed wrote or kept carries its file's claims, a block or none.
        pagesClaims.set(pkg, outcomes.flatMap((o) => (o.action === "error" || o.action === "skip" ? [] : [{ name: o.name, claims: o.claims ?? [] }])));
        for (const o of outcomes) {
          // Taken back by retiring: a page this call made, never one an update rewrote.
          if (o.action === "create" || (o.action === "update" && !update)) written.push({ name: o.name, file: o.file });
          if (o.action === "error" || o.action === "skip") {
            throw conflict(o.action === "skip" ? `Concept ${o.name} was taken by someone else during the install` : `Concept ${o.name}: ${o.error}`);
          }
          const status: InstallItemStatus = o.action === "keep" ? (o.edited ? "modified" : "present") : o.action === "update" && update ? "updated" : "installed";
          reports.get(pkg)!.push({ kind: "concept", name: o.name, status, ...(aside.has(o.name) ? { setAside: {} } : {}) });
        }
      }
    }
  } catch (err) {
    await takeBack(deps, wrote, conceptsWritten);
    throw err;
  }

  // Each release's types carry its stamp, so a package of graph types alone
  // is listed as installed (installed.ts); a type its earlier release
  // declared and this one does not loses it. Once everything else is in, as
  // the versions' stamps: a failed install leaves its package unlisted (its
  // types stay, as types always do).
  if (deps.graph) {
    await stampPackageTypes(
      deps.graph,
      members.map((m) => ({
        package: m.info.manifest.package,
        stamp: { package: m.info.manifest.package, version: m.info.manifest.version, digest: m.info.digest, source: m.source, ...(m.commit ? { commit: m.commit } : {}), door: opts.door, at },
        types: m.info.items.filter((i) => i.kind === "type").map((i) => i.name),
      })),
    );
  }

  // The repo's door: the versions whose content is the commit's, stamped
  // with it in place (`PublishOptions.stamp`) — the package wrote them now.
  for (const { m, item } of stamps) {
    const opt = options(m, { action: "stamp" }, item);
    if (item.kind === "step") await deps.workspace.publishStep(item.name, await readFile(join(m.info.dir, item.path), "utf-8"), undefined, undefined, opt);
    else if (item.kind === "workflow") await deps.workspace.publishWorkflowByContent(item.name, await readFile(join(m.info.dir, item.path), "utf-8"), undefined, undefined, undefined, opt);
    else if (item.kind === "app") {
      const rec = await deps.workspace.getApp(item.name);
      if (rec) await deps.workspace.publishApp(item.name, rec.hash, rec.manifest, opt);
    }
    done(m, item.kind as Wrote["kind"], item.name, { action: "stamp" });
  }
  // A step's fence is read off its version's stamp (src/packages/fence.ts):
  // the registry takes the release's.
  if (stamps.some((s) => s.item.kind === "step")) await deps.getRegistry();

  // What the release no longer ships, once the release is in: retired when
  // untouched, kept when forked. A removal that fails is said, never a
  // reason to take the release back.
  if (retiring.length) {
    tell({ phase: "retiring", total: retiring.length });
    for (const r of retiring) {
      const report = reports.get(r.pkg)!;
      if (!r.go) {
        report.push({ kind: r.item.kind, name: r.item.name, status: "kept", reason: r.reason! });
        continue;
      }
      if (r.item.kind === "concept") continue; // retired below, by their stamps
      try {
        if (r.item.kind === "workflow") {
          await opts.forget?.(r.item.name);
          await deps.workspace.deleteWorkflow(r.item.name);
        } else if (r.item.kind === "app") await (deps.apps ? deps.apps.delete(r.item.name) : deps.workspace.deleteApp(r.item.name));
        else if (r.item.kind === "step") await deps.workspace.deleteStep(r.item.name);
        report.push({ kind: r.item.kind, name: r.item.name, status: "retired" });
      } catch (err) {
        warnings.push(`the ${r.item.kind} ${r.item.name}, which the release no longer ships, was not removed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const pages = retiring.filter((r) => r.go && r.item.kind === "concept");
    if (pages.length && deps.graph) {
      const schema = await deps.graph.schemas.schema("Concept");
      for (const [pkg, all] of groupBy(pages)) {
        const held = schema ? await heldPages(deps.graph, schema, all) : new Map<string, string>();
        for (const [name, under] of held) reports.get(pkg)!.push({ kind: "concept", name, status: "kept", reason: keptFor(under) });
        const names = all.filter((n) => !held.has(n));
        const files = new Map((await packageConcepts(deps.graph, pkg)).map((c) => [c.name, c.file]));
        const gone = schema ? new Set(await retireConcepts(deps.graph, schema, { dir: "", prefix: conceptPrefix(pkg) }, names.flatMap((name) => (files.has(name) ? [{ name, file: files.get(name)! }] : [])))) : new Set<string>();
        for (const name of names) {
          if (gone.has(name)) reports.get(pkg)!.push({ kind: "concept", name, status: "retired" });
          else warnings.push(`the Concept ${name}, which the release no longer ships, was not retired`);
        }
      }
    }
    if (retiring.some((r) => r.go && r.item.kind === "step")) await deps.getRegistry();
  }

  // The contract, once everything it names is here: each member's claims
  // about its steps and workflows, as the release has them, whether or not
  // the install wrote the item — so a release that changes only a check
  // reaches every box that follows it (`applyPackageClaims`: what the
  // package wrote follows its files, a claim or check they drop retired;
  // what anyone else wrote stays). A claim
  // that will not write is said, never a reason to take the install back:
  // the code is in.
  const published = new Set(wrote.map((w) => `${w.kind}:${w.name}`));
  if (checked.members.some((m) => m.claims.some((c) => c.claims.length))) tell({ phase: "claims" });
  for (const m of checked.members) {
    if (!m.claims.length) continue;
    if (!deps.claims) {
      for (const c of m.claims) {
        if (c.claims.length && published.has(`${c.subject.kind}:${c.subject.name}`)) warnings.push(`the claims of ${c.subject.name} were not recorded: this server keeps no claims (they need a graph)`);
      }
      continue;
    }
    const outcomes = await deps.claims.applyPackageClaims(m.claims, m.info.manifest.package);
    for (const [i, c] of m.claims.entries()) {
      const o = outcomes[i]!;
      if (o.error) warnings.push(`${c.subject.name}: its claims were not all recorded: ${o.error}`);
      // `run_when: publish` checks, over a version written now or a contract that changed.
      if (!published.has(`${c.subject.kind}:${c.subject.name}`) && !o.added && !o.checks) continue;
      const ref: SubjectRef = c.subject.kind === "step" ? { kind: "step", type: c.subject.name } : { kind: "workflow", name: c.subject.name };
      await deps.verifyPublish?.(ref).catch(() => undefined);
    }
  }

  // A page's claims, by its package, once its pages and the steps their
  // checks name are in: a sentence the file no longer carries is retired.
  for (const [pkg, pages] of pagesClaims) {
    if (!pages.length) continue;
    if (!deps.pageClaims) {
      if (pages.some((p) => p.claims.length)) warnings.push(`the claims of ${pkg}'s pages were not recorded: this server keeps no claims (they need a graph)`);
      continue;
    }
    if (pages.some((p) => p.claims.length)) tell({ phase: "claims", package: pkg });
    warnings.push(...(await deps.pageClaims(pages, pkg)));
  }

  // Its claim sets: claims about a workflow it does not ship, and their
  // cases, once everything their checks name is in. Every member, sets or
  // none: a release that drops a set retires what it said.
  for (const m of checked.members) {
    const sets = m.info.claimSets ?? [];
    if (!deps.claimSets) {
      if (sets.length) warnings.push(`the claim sets of ${m.info.manifest.package} were not recorded: this server keeps no claims (they need a graph)`);
      continue;
    }
    if (sets.length) tell({ phase: "claims", package: m.info.manifest.package });
    warnings.push(...(await deps.claimSets(sets, m.info.manifest.package)));
  }

  const root = members.at(-1)!;
  const kinds = ["type", "step", "workflow", "app", "concept"];
  for (const items of reports.values()) items.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || a.name.localeCompare(b.name));
  return {
    package: root.info.manifest.package,
    digest: root.info.digest,
    packages: members.map((m) => {
      const items = reports.get(m.info.manifest.package)!;
      const here = before.get(m.info.manifest.package);
      const moved = !!here?.digest && here.digest !== m.info.digest;
      // A package of claim sets alone writes no item: new here, it is installed.
      const changed = items.some((i) => ["installed", "updated", "diverged", "retired"].includes(i.status)) || (!here?.digest && !!m.info.claimSets?.length);
      return {
        package: m.info.manifest.package,
        version: m.info.manifest.version,
        digest: m.info.digest,
        source: m.source,
        ...(m.commit ? { commit: m.commit } : {}),
        status: moved ? "updated" : changed ? "installed" : "present",
        ...(moved ? { from: { ...(here!.version ? { version: here!.version } : {}), digest: here!.digest } } : {}),
        items,
      };
    }),
    missing: await missingFor(deps, members, opts.actor),
    warnings,
  };
}

/** Each package asked for, and first every package it requires that is not
 *  installed here at its pin, each resolved from its source hint unless the
 *  cache holds its digest already — in install order, requirements first.
 *  Exact pins union; a name pinned at two digests is refused, and so is one
 *  required at one digest and installed at another — unless the distro's
 *  door is installing, which updates it first (§4). */
async function resolveSet(
  deps: PackageDeps,
  refs: PackageRef[],
  installed: Map<string, InstalledPackage>,
  door: PackageDoor,
  actor?: string,
): Promise<Member[]> {
  const order: Member[] = [];
  const inSet = new Map<string, string>();
  // A `git+` ref's token: the one for its host (src/git-hosts.ts), read as
  // the actor when the deployment keeps per-actor secrets (theirs first,
  // then the deployment's).
  const secrets = actor && deps.secrets?.forPrincipal ? deps.secrets.forPrincipal(actor) : deps.secrets;
  const git = {
    ...(deps.gitSecret ? { gitSecret: deps.gitSecret } : {}),
    ...(deps.gitLocal ? { gitLocal: true } : {}),
    ...(deps.shell ? { shell: deps.shell } : {}),
    ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
  };
  const secret = secrets ? { secret: (name: string) => secrets.get(name) } : {};
  // A token goes only where a person pointed it: the refs asked for, and a
  // requirement on the same host as one of them — never a host only a
  // package's requirement names, so a package cannot spend another token.
  const tokenHosts = new Set(refs.map((r) => gitHostOfRef(r.ref)).filter((h): h is string => !!h));
  const tokenFor = (ref: string, asked: boolean) => (asked || tokenHosts.has(gitHostOfRef(ref) ?? "") ? secret : {});
  const visit = async (ref: string, digest: string | undefined, base: string | undefined, expected?: { package: string; by: string }, url?: string, commit?: string, named?: string): Promise<void> => {
    const asked = !expected;
    // A `pk:` ref is always resolved: the catalog is the key's word on the
    // release, and the resolve records the key and URL the install pins.
    // A pinned `file:` or `git+` ref the cache holds is taken from it.
    const cached = digest && !ref.startsWith("pk:") ? await deps.cache.get(digest) : undefined;
    const resolved = cached
      ? undefined
      : await resolvePackage(ref, { cache: deps.cache, ...(digest ? { digest } : {}), ...(base ? { base } : {}), ...(url ? { url } : {}), ...(deps.fetch ? { fetch: deps.fetch } : {}), ...git, ...tokenFor(ref, asked) });
    const info = cached ?? resolved!;
    const pkg = info.manifest.package;
    // A bundle is followed, part by part, never installed (./subscriptions.ts).
    if (info.manifest.bundle) {
      throw new Error(`package_is_bundle: ${pkg} is a bundle of ${info.manifest.bundle.length} package(s), followed by their branches, not installed — subscribe to its repository (PUT /packages/subscriptions/:id { ref }), or install a package it lists`);
    }
    if (expected && pkg !== expected.package) {
      throw new Error(`package_name_mismatch: ${expected.by} requires ${expected.package} from ${ref}, which is the package ${pkg}`);
    }
    if (named && pkg !== named) throw new Error(`package_name_mismatch: the index lists ${named} at ${ref}, which holds the package ${pkg}`);
    // Asked for once already — as another package's requirement, or twice.
    const seen = inSet.get(pkg);
    if (seen !== undefined) {
      if (seen !== info.digest) throw conflict(`${pkg} is asked for at two digests, ${seen} and ${info.digest}`);
      return;
    }
    inSet.set(pkg, info.digest);
    const member: Member = {
      info,
      source: resolved?.source ?? { ref },
      ...(resolved?.key ? { key: resolved.key } : {}),
      // A caller that read the digest at a commit (a `git+` ref, a
      // subscription to one) names it.
      ...(resolved?.commit ? { commit: resolved.commit } : cached && commit ? { commit } : {}),
      ...(ref.startsWith("file:") ? { base: fileRefPath(ref, base) } : {}),
    };
    for (const req of info.manifest.requires?.packages ?? []) {
      const pinned = inSet.get(req.package);
      if (pinned !== undefined) {
        if (pinned !== req.digest) throw conflict(`${req.package} is required at two digests, ${pinned} and ${req.digest} (by ${pkg})`);
        continue;
      }
      const here = installed.get(req.package);
      if (here?.digest === req.digest) continue;
      if (here && door !== "distro") {
        throw conflict(`${pkg} requires ${req.package} at ${req.digest}, and this strut server has it at ${here.digest ?? "another digest"} — updating a package from a person's door is not built yet`);
      }
      await visit(req.source, req.digest, member.base, { package: req.package, by: pkg });
    }
    order.push(member);
  };
  for (const r of refs) await visit(r.ref, r.digest, undefined, undefined, r.url, r.commit, r.named);
  return order;
}

interface Checked {
  /** Each workflow, step and app of the set, by kind and name (`keyOf`): what the install does with it. */
  plan: Map<string, ItemPlan>;
  /** By package: the items installed here that its release no longer
   *  ships (an update through the distro's door). */
  dropped: Map<string, InstalledItem[]>;
  conceptsOn: boolean;
  warnings: string[];
  /** The apps to publish, built once in their staged directory, in the
   *  order they can be published: each after the set's apps it imports. */
  apps: Array<{ name: string; dir: string; member: Member }>;
  /** The set's graph types, checked, parents first. */
  types: CheckedTypes;
}

/** A step or workflow a member ships, with its claims: none when its file
 *  carries none, and what the package said about it is then retired. */
interface MemberClaims {
  subject: { kind: "workflow" | "step"; name: string };
  claims: NonNullable<ReturnType<typeof readClaimsBlock>>;
}

/** Everything that can refuse the install, before it writes. Adds each
 *  member's claims to it. */
async function checkSet(
  deps: PackageDeps,
  members: Member[],
  registry: StepRegistry,
  installed: Map<string, InstalledPackage>,
  scratch: string,
  door: PackageDoor,
  take: { adoptLocal: boolean; takeOver: boolean; team?: TeamInstall } = { adoptLocal: false, takeOver: false },
): Promise<Checked & { members: Array<Member & { claims: MemberClaims[] }> }> {
  const out: Checked = { plan: new Map(), dropped: new Map(), conceptsOn: false, warnings: [], apps: [], types: { types: [], byPackage: new Map() } };
  const sealed = deps.sealed ?? sealedStepPatterns();
  const problems: string[] = [];

  // What the set adds, for the names its workflows may use.
  const setSteps = new Set(members.flatMap((m) => m.info.items.filter((i) => i.kind === "step" && !i.helper).map((i) => i.name)));
  const setWorkflows = new Set(members.flatMap((m) => m.info.items.filter((i) => i.kind === "workflow").map((i) => i.name)));
  const knownStep = (type: string) => !!registry[type] || setSteps.has(type);
  const workspaceWorkflows = new Set((await deps.workspace.listWorkflows()).map((w) => w.name));
  const workspaceSteps = Object.keys(await deps.workspace.getActiveStepHashes());
  const workspaceApps = (await deps.workspace.listApps()).map((a) => a.name);

  const concepts = new Map<string, string>(); // page name → the package that ships it
  for (const m of members) {
    const pkg = m.info.manifest.package;
    if (!deps.apps && m.info.items.some((i) => i.kind === "app")) {
      throw new Error(`package_unsupported: ${pkg} ships an app (apps/), and this strut server hosts no apps`);
    }
    const here = installed.get(pkg);
    // A package opened here as a git repo changes through its commits alone
    // (./repos.ts): no other door writes it.
    if (here?.door === "repo" && door !== "repo") throw repoOwned(pkg);
    if (here && door === "install") {
      if (here.door === "distro") throw new Error(`package_distro_owned: ${pkg} was installed here by the distro, which updates and removes it`);
      if (here.digest && here.digest !== m.info.digest) {
        throw new Error(`package_update_not_built: ${pkg} ${here.version ?? ""} is installed here at ${here.digest}; updating it to ${m.info.digest} from a person's door is not built yet (it asks first) — uninstall it first (DELETE /packages/${pkg})`.replace("  ", " "));
      }
      if (!here.digest) await sameConcepts(deps, m, here);
    }
    // Moving a person's install to its repo takes it over in place (`takeOver`).
    // The distro's is refused: its next release would find the package a
    // repo's, and its subscription could not apply.
    if (here && door === "repo" && here.door !== "repo" && !(take.takeOver && here.door === "install")) {
      throw conflict(
        here.door === "distro"
          ? `${pkg} is installed here by the distro, which updates it — stop its subscription and uninstall it first (DELETE /packages/${pkg}), then open its repo`
          : `${pkg} is installed here already (from ${here.source?.ref ?? "a package"}) — move it to its repo (Packages → Move to a repo), which keeps the edits made here, or uninstall it first (DELETE /packages/${pkg})`,
      );
    }
    const mine = new Map((here?.items ?? []).map((i) => [keyOf(i), i]));
    if (here && (door === "distro" || door === "repo")) {
      const ships = new Set(m.info.items.map((i) => `${i.kind}:${i.name}`));
      const gone = here.items.filter((i) => !ships.has(`${i.kind}:${i.name}`));
      if (gone.length) out.dropped.set(pkg, gone);
    }

    // The prefix holds this package's items alone — but for a repo already
    // opened here (its commit applied, or the repo opened again after a
    // close), whose author added items under it (an open repo takes new
    // names): the commit makes them the package's, and one it does not hold
    // stays local. A first Open refuses them, as a person's door does.
    const under = (name: string) => name.startsWith(`${pkg}/`);
    // A team's package takes what was made here under its prefix too
    // (`InstallOptions.team`): a member adds to it, and a push carries it.
    const team =
      door === "distro" && take.team
        ? { own: take.team.own.includes(m.info.digest), locked: take.team.locked, ...(here?.digest ? { prev: await deps.cache.get(here.digest).catch(() => undefined) } : {}) }
        : undefined;
    const takesLocal = (door === "repo" && (here?.door === "repo" || take.adoptLocal || take.takeOver)) || !!team;
    const local = new Map<string, InstalledItem>();
    for (const [kind, names] of [["workflow", [...workspaceWorkflows]], ["step", workspaceSteps], ["app", workspaceApps]] as const) {
      for (const name of names.filter(under)) {
        if (mine.has(keyOf({ kind, name }))) continue;
        if (takesLocal) local.set(keyOf({ kind, name }), { kind, name, modified: true });
        else problems.push(`the ${kind} ${name} is a local one under ${pkg}/`);
      }
    }

    for (const item of m.info.items) {
      if (item.kind === "step" || item.kind === "workflow" || item.kind === "app") {
        const at = mine.get(keyOf(item)) ?? local.get(keyOf(item));
        // Taken over, a fork stays active: the commit's version is recorded
        // beside it (the one it was forked from, stamped the commit's), so
        // the package reads as the repo's and the fork as its pending edit.
        out.plan.set(keyOf(item), at ? (take.takeOver && at.modified ? { action: "diverge" } : await planItem(deps, m, item, at, door, team)) : { action: "new" });
        if (item.kind === "step" && isSealedStep(item.name, undefined, sealed)) problems.push(`${item.name} is in a sealed namespace (${sealed.join(", ")}): those are strut's`);
        if (item.kind === "step" && !at && registry[item.name] && !workspaceSteps.includes(item.name) && !deps.registryHoldsPackages) problems.push(`${item.name} is a step strut ships`);
        if (item.kind === "app" && isFirstPartyName(item.name)) problems.push(`the app ${item.name} is under ${FIRST_PARTY_PREFIX}: those are strut's`);
      }
      if (item.kind === "concept") {
        const other = concepts.get(item.name);
        if (other) problems.push(`the Concept ${item.name} is in both ${other} and ${pkg}`);
        concepts.set(item.name, pkg);
      }
    }
  }
  // One secret for each git host on the box (src/git-hosts.ts): strut's
  // own, the packages here the set does not replace, then the set's.
  const inSet = new Set(members.map((m) => m.info.manifest.package));
  problems.push(
    ...gitHostProblems([
      { by: "strut", git: STRUT_GIT_HOSTS },
      ...[...installed.values()].filter((p) => !inSet.has(p.package) && holdsItsOwn(p)).map((p) => ({ by: p.package, ...(p.provides?.git ? { git: p.provides.git } : {}) })),
      ...members.map((m) => ({ by: m.info.manifest.package, ...(m.info.gitHosts ? { git: m.info.gitHosts } : {}) })),
    ]),
  );
  // One package answers the `human` step on the box (src/human-provider.ts).
  problems.push(
    ...humanProviderProblems([
      ...[...installed.values()].filter((p) => !inSet.has(p.package) && holdsItsOwn(p)),
      ...members.map((m) => ({ package: m.info.manifest.package, ...(m.info.human ? { provides: { human: m.info.human } } : {}) })),
    ]),
  );
  if (problems.length) throw conflict(problems.join("; "));

  // The files: what each workflow names must be here or in the set; claims parse.
  const bad: string[] = [];
  // Strut's steps a `job:` names: each one a package may grant
  // (src/job-seed.ts). `approve` is within `tools` (format.ts).
  const sources = deps.stepSources?.() ?? {};
  for (const m of members) {
    for (const t of strutGrants(m.info.manifest.package, m.info.job?.tools ?? [])) {
      const problem = strutGrantProblem(t, registry, sources, sealed);
      if (problem) bad.push(`${MANIFEST_FILE}: job.tools: ${problem}`);
    }
    // A forge's steps (plans/package-seams.md §4): each one here, the
    // package's own or strut's.
    for (const h of m.info.gitHosts ?? []) {
      for (const field of FORGE_STEPS) {
        const t = h[field];
        if (t && !knownStep(t)) bad.push(`${MANIFEST_FILE}: provides.git: ${h.host}'s ${field} names the step ${t}, which is neither on this strut server nor in the package`);
      }
    }
  }
  const withClaims: Array<Member & { claims: MemberClaims[] }> = [];
  for (const m of members) {
    const claims: MemberClaims[] = [];
    // A bare name in the package is its own item first, as the runner will
    // find it (src/package-lookup.ts); a check's step is written as it.
    const pkg = m.info.manifest.package;
    const stepHere = (t: string) => knownStep(t) || knownStep(`${pkg}/${t}`);
    const workflowHere = (w: string) => [w, `${pkg}/${w}`].some((n) => setWorkflows.has(n) || workspaceWorkflows.has(n));
    const own = (block: MemberClaims["claims"]): MemberClaims["claims"] =>
      block.map((c) => ({ ...c, checks: c.checks.map((k) => (k.type ? { ...k, type: stepInPackage(pkg, k.type, knownStep) } : k)) }));
    for (const item of m.info.items) {
      if (item.kind === "workflow") {
        const text = await readFile(join(m.info.dir, item.path), "utf-8");
        try {
          assertValidWorkflowYaml(text);
        } catch (err) {
          bad.push(`${item.path}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        const parsed = (loadYaml(text) ?? {}) as { name?: unknown; steps?: unknown };
        if (parsed.name !== undefined && parsed.name !== item.name) bad.push(`${item.path} says name: ${String(parsed.name)} — a workflow's name is its path, ${item.name}`);
        if (!Array.isArray(parsed.steps)) {
          bad.push(`${item.path}: a workflow has a steps list`);
          continue;
        }
        bad.push(...namesIn(parsed.steps as Step[], stepHere, workflowHere).map((p) => `${item.path} ${p}`));
        const block = readClaimsBlock(parsed);
        if (block) bad.push(...checkTypes(block, stepHere).map((p) => `${item.path} claims: ${p}`));
        claims.push({ subject: { kind: "workflow", name: item.name }, claims: block ? own(block) : [] });
      } else if (item.kind === "step" && !isHelper(item)) {
        const findings = lintStepSource(await readFile(join(m.info.dir, item.path), "utf-8"));
        if (findings.length) out.warnings.push(`${item.name} reaches past ctx.services:\n${formatStepLint(findings)}`);
        const subject = { kind: "step" as const, name: item.name };
        if (!item.claims) {
          claims.push({ subject, claims: [] });
          continue;
        }
        try {
          const block = readClaimsBlock({ claims: loadYaml(await readFile(join(m.info.dir, item.claims), "utf-8")) });
          if (block) bad.push(...checkTypes(block, stepHere).map((p) => `${item.claims}: ${p}`));
          claims.push({ subject, claims: block ? own(block) : [] });
        } catch (err) {
          bad.push(`${item.claims}: ${(err instanceof Error ? err.message : String(err)).replace("Workflow YAML has an invalid `claims:` block", "not a list of claims")}`);
        }
      }
    }
    // A claim set's workflow is another's, here or in the set; its checks name steps that are.
    for (const set of m.info.claimSets ?? []) {
      if (!setWorkflows.has(set.workflow) && !workspaceWorkflows.has(set.workflow)) bad.push(`${set.path}: its claims are about the workflow ${set.workflow}, which is neither on this strut server nor in the packages`);
      bad.push(...checkTypes(set.claims, knownStep).map((p) => `${set.path}: ${p}`));
    }
    withClaims.push({ ...m, claims });
  }
  if (bad.length) throw new Error(`bad_package: ${bad.join("; ")}`);

  // Steps: each one the install makes active LOADS, as its own type,
  // before anything is written.
  bad.push(...(await trialLoad(deps, members, out.plan, join(scratch, "trial"))));
  if (bad.length) throw new Error(`bad_package: ${bad.join("; ")}`);

  // Apps: each one the install publishes BUILDS against this strut's kit,
  // with the set's workflows and apps in reach, before anything is written.
  const publishes = (name: string) => ["new", "update", "diverge"].includes(out.plan.get(keyOf({ kind: "app", name }))?.action ?? "");
  const staged = new Map<string, { dir: string; hash: string; member: Member; path: string }>();
  for (const m of members) {
    for (const item of m.info.items.filter((i) => i.kind === "app" && publishes(i.name))) {
      const dir = join(scratch, ...item.name.split("/"));
      await copyAppDir(join(m.info.dir, item.path), dir, { dist: false });
      staged.set(item.name, { dir, hash: await treeHash(dir), member: m, path: item.path });
    }
  }
  const imports = new Map<string, string[]>();
  for (const [name, app] of staged) {
    const read = await readManifest(app.dir);
    if (!read.ok) {
      bad.push(`${app.path}/app.yaml: ${read.errors.join("; ")}`);
      continue;
    }
    for (const g of read.manifest.grants.steps) {
      const appPkg = packagePrefixOf(name);
      if (!g.includes("*") && !knownStep(baseType(g)) && !(appPkg && knownStep(`${appPkg}/${baseType(g)}`))) {
        bad.push(`the app ${name} grants the step ${g}, which is neither on this strut server nor in the packages`);
      }
    }
    const base = deps.apps!.buildDeps(name);
    const buildDeps: AppBuildDeps = {
      ...base,
      // An app of the set resolves to its staged directory; a pin of one is
      // this strut's label, which it has none of yet.
      resolveApp: async (n, v) => {
        const s = staged.get(n);
        if (s) return v ? null : { name: n, version: "install", dir: s.dir, hash: s.hash };
        return base.resolveApp ? base.resolveApp(n, v) : null;
      },
      installedApps: async () => [...new Set([...((await base.installedApps?.()) ?? []), ...staged.keys()])].sort(),
      workflowExists: async (wf) => setWorkflows.has(wf) || ((await base.workflowExists?.(wf)) ?? false),
    };
    const built = await buildApp(app.dir, buildDeps);
    if (!built.ok) bad.push(`the app ${name} does not build on this strut server — ${built.errors.join("; ")}`);
    else imports.set(name, built.imports.map((i) => i.name).filter((n) => staged.has(n)));
  }
  if (bad.length) throw new Error(`bad_package: ${bad.join("; ")}`);
  // Each after the apps of the set it imports (the build refuses a cycle).
  const placed = new Set<string>();
  for (let progress = true; progress; ) {
    progress = false;
    for (const [name, app] of staged) {
      if (placed.has(name) || !(imports.get(name) ?? []).every((n) => placed.has(n))) continue;
      placed.add(name);
      out.apps.push({ name, dir: app.dir, member: app.member });
      progress = true;
    }
  }

  // Concepts: a page's name may be taken only by this package; each parent must exist.
  if (concepts.size > 0) {
    const schema = deps.graph ? await deps.graph.schemas.schema("Concept") : undefined;
    if (!deps.graph || !schema) {
      out.warnings.push(`the Concepts (${[...concepts.keys()].join(", ")}) were not installed: ${deps.graph ? "the graph has no Concept schema" : "this server has no graph"}`);
    } else {
      out.conceptsOn = true;
      const problems: string[] = [];
      // Every page first, then the graph's nodes under their names and
      // their outside parents in one read (a package's tree is hundreds of pages).
      const pages: Array<{ pkg: string; page: ConceptFile }> = [];
      for (const m of members) {
        const pkg = m.info.manifest.package;
        for (const item of m.info.items.filter((i) => i.kind === "concept")) {
          pages.push({ pkg, page: parseConceptFile(item.path.slice("concepts/".length), await readFile(join(m.info.dir, item.path), "utf-8"), conceptPrefix(pkg)) });
        }
      }
      const found = await findConcepts(deps.graph, schema, [...pages.map((p) => p.page.name), ...pages.flatMap((p) => p.page.parents.filter((n) => !concepts.has(n)))]);
      for (const { pkg, page } of pages) {
        const existing = found.get(page.name);
        const stamp = typeof existing?.unique_source_id === "string" ? existing.unique_source_id : undefined;
        // A repo's door takes a page made here (no stamp) as the package's —
        // for a repo already opened here (its author added it) or Create
        // repo's (it is the page the package was built from), never a first Open.
        const adopts = (door === "repo" && (take.adoptLocal || installed.get(pkg)?.door === "repo")) || (door === "distro" && members.some((x) => x.info.manifest.package === pkg && take.team?.own.includes(x.info.digest)));
        if (existing && !existing.deleted && !stamp?.startsWith(conceptPrefix(pkg)) && !(adopts && !stamp)) {
          problems.push(`the Concept ${page.name} is in the graph already, ${stamp ? `stamped ${stamp.replace(/@.*$/, "")}` : "made here"}`);
        }
        for (const name of page.parents.filter((p) => !concepts.has(p))) {
          const parent = found.get(name);
          if (!parent || parent.deleted) problems.push(`the Concept ${page.name} hangs under ${name}, which is neither in the graph nor in the packages`);
        }
        const { left } = declaredAttributes(schema, page.attributes);
        if (left.length) out.warnings.push(`the Concept ${page.name} is installed without ${left.join(", ")}: this graph's Concept does not declare ${left.length === 1 ? "it" : "them"}`);
      }
      if (problems.length) throw conflict(problems.join("; "));
    }
  }
  // Graph types: each file read, and the set checked against the graph.
  const typeProblems: string[] = [];
  out.types = await checkPackageTypes(
    deps.graph,
    // An update's own types: what its installed release declared.
    members.map((m) => ({ pkg: m.info.manifest.package, dir: m.info.dir, items: m.info.items, read: (path: string) => readFile(join(m.info.dir, path), "utf-8"), own: installed.get(m.info.manifest.package)?.graphTypes })),
    typeProblems,
    out.warnings,
  );
  if (typeProblems.length) throw conflict(typeProblems.join("; "));
  // The domains a package keeps to itself: one package's, its own types alone.
  await checkPrivateDomains(
    deps.graph,
    members.map((m) => ({ pkg: m.info.manifest.package, domains: m.info.manifest.private?.domains ?? [], kept: installed.get(m.info.manifest.package)?.privateDomains })),
    out.types,
    [...installed.values()].filter((p) => !inSet.has(p.package) && holdsItsOwn(p)),
    typeProblems,
  );
  if (typeProblems.length) throw conflict(typeProblems.join("; "));
  return { ...out, members: withClaims };
}

/** A package of Concepts alone, installed with no record of its digest (the
 *  cache lost it): the same digest only when every page here is stamped from
 *  a file this package ships, at that file's hash. */
async function sameConcepts(deps: PackageDeps, m: Member, here: InstalledPackage): Promise<void> {
  const pkg = m.info.manifest.package;
  const files = new Map<string, string>();
  for (const item of m.info.items.filter((i) => i.kind === "concept")) {
    files.set(item.path.slice("concepts/".length), conceptHash(await readFile(join(m.info.dir, item.path), "utf-8")));
  }
  for (const c of await packageConcepts(deps.graph, pkg)) {
    if (files.get(c.file) !== c.hash) {
      throw new Error(`package_update_not_built: ${pkg} is installed here from other files (${here.items.length} item(s)); updating it is not built yet — uninstall it first (DELETE /packages/${pkg})`);
    }
  }
}

/** What an install does with an item it ships that is here already (§4's
 *  table, through the distro's door). A person's door installs only what is
 *  missing, so it leaves every item that is here as it is. */
async function planItem(
  deps: PackageDeps,
  m: Member,
  item: PackageItem,
  at: InstalledItem,
  door: PackageDoor,
  /** A team's package (`InstallOptions.team`): is the release this strut's
   *  own push, what is locked, and the release installed before (none when
   *  the cache no longer holds it: every edit then counts as changed under). */
  team?: { own: boolean; locked: string[]; prev?: CachedPackage | undefined },
): Promise<ItemPlan> {
  if (door === "install") return { action: at.modified ? "modified" : "present" };
  const active = await activeVersion(deps, item.kind as Wrote["kind"], item.name);
  if (!active) return { action: "new" };
  const hash = (await itemHash(m.info, item))!;
  if (door === "repo") {
    // The commit is the truth: its content made active, a fork's too.
    if (active.hash !== hash) return { action: "update", previous: active.label };
    const stamped = active.source === "repo" && active.upstream?.digest === m.info.digest && active.upstream?.commit === m.commit;
    return stamped ? { action: "present" } : { action: "stamp" };
  }
  // The release's content already, from another release — or this one,
  // put here by another door or source (a person's install, a boot list, a
  // subscription since stopped), which this one now follows: stamped with
  // it in place, so what is installed reads this release and this source —
  // and a release that changes only its strut.yaml (its `job:`, `provides`,
  // `schedules`) is followed. A fork stays a fork — but in a team's
  // package, where an edit with the release's content IS the release's.
  const theirs = active.upstream?.digest !== m.info.digest || active.source !== door || active.upstream?.source.ref !== m.source.ref;
  if (active.hash === hash) return (!at.modified && theirs) || (at.modified && team) ? { action: "stamp" } : { action: "present" };
  if (!at.modified) return { action: "update", previous: active.label };
  // An edit, and the release differs from it. A team's release that
  // CHANGED the item wins: the edit is set aside, in the item's version
  // list. Not one this strut pushed (the edit was made on top of it), not
  // a release that left the item as the edit found it, and not a locked edit.
  if (!team || team.own) return { action: "diverge" };
  if ((await itemHash(team.prev, item)) === hash) return { action: "diverge" };
  return team.locked.includes(keyOf(item)) ? { action: "diverge", behind: true } : { action: "update", previous: active.label, aside: true };
}

/** The content hash of a workflow, step or app in a cached package, as its
 *  version record carries it; none when the package does not hold it. */
async function itemHash(info: CachedPackage | undefined, item: Pick<PackageItem, "kind" | "name">): Promise<string | undefined> {
  const held = info?.items.find((i) => i.kind === item.kind && i.name === item.name);
  if (!info || !held) return undefined;
  const path = join(info.dir, held.path);
  return item.kind === "app" ? treeHash(path) : contentHash(await readFile(path, "utf-8"));
}

/** Is every workflow, step and app of a release here as the release has it? */
export async function isAsReleased(deps: PackageDeps, info: CachedPackage): Promise<boolean> {
  for (const i of info.items) {
    if (i.kind !== "workflow" && i.kind !== "step" && i.kind !== "app") continue;
    if ((await activeVersion(deps, i.kind, i.name))?.hash !== (await itemHash(info, i))) return false;
  }
  return true;
}

/** An item's active version: its label and content hash. */
async function activeVersion(
  deps: PackageDeps,
  kind: Wrote["kind"],
  name: string,
): Promise<{ label: string; hash?: string; source?: VersionSource; upstream?: Upstream } | undefined> {
  const of = (label: string, v: { hash?: string; source?: VersionSource; upstream?: Upstream } | undefined) => ({
    label,
    ...(v?.hash ? { hash: v.hash } : {}),
    ...(v?.source ? { source: v.source } : {}),
    ...(v?.upstream ? { upstream: v.upstream } : {}),
  });
  if (kind === "workflow") {
    const meta = await deps.workspace.getWorkflowMetadata(name);
    return meta ? of(meta.active, meta.versions[meta.active]) : undefined;
  }
  if (kind === "step") {
    const meta = await deps.workspace.getStepMetadata(name);
    return meta ? of(meta.active, meta.versions[meta.active]) : undefined;
  }
  const rec = await deps.workspace.getApp(name);
  return rec ? of(rec.active, rec.versions[rec.active]) : undefined;
}

/** Load each step the install makes active, as discovery would, from a
 *  trial directory that holds its namespace as it will be: the release's
 *  file for what the install writes or already has as the release has it,
 *  this strut's own for a fork it leaves active (§12 step 6). Nothing is
 *  written to the workspace. The problems, each naming the step. */
async function trialLoad(deps: PackageDeps, members: Member[], plan: Map<string, ItemPlan>, dir: string): Promise<string[]> {
  const fileOf = (name: string) => join(dir, ...`${name}.ts`.split("/"));
  const check: string[] = [];
  for (const m of members) {
    for (const item of m.info.items.filter((i) => i.kind === "step")) {
      const action = plan.get(keyOf(item))?.action;
      const local = action === "modified" || action === "diverge";
      const code = local ? (await deps.workspace.getStepSource(item.name))?.code : await readFile(join(m.info.dir, item.path), "utf-8");
      if (code === undefined) continue;
      await mkdir(dirname(fileOf(item.name)), { recursive: true });
      await writeFile(fileOf(item.name), code);
      if (!isHelper(item) && (action === "new" || action === "update")) check.push(item.name);
    }
  }
  if (!check.length) return [];
  await ensureEsmScope(dir);
  const problems: string[] = [];
  for (const name of check) {
    const r = await stepFileType(fileOf(name));
    if ("error" in r) problems.push(`the step ${name} — ${r.error}`);
    else if (r.type !== name) problems.push(`the step ${name} — its defineStep says type "${r.type}" — a step's type is its path, ${name}`);
  }
  return problems;
}

/** An item a release no longer ships, and whether it goes. */
interface Retirement {
  pkg: string;
  item: InstalledItem;
  go: boolean;
  /** Why it stays. */
  reason?: string;
}

/** What each release drops (§4): an untouched item goes; a fork, an edited
 *  Concept and a page whose edit cannot be told stay, and so does a helper
 *  while a step of the package stays forked (it may import the helper). */
function retirements(checked: Checked, members: Member[], door: PackageDoor, takeOver = false): Retirement[] {
  const out: Retirement[] = [];
  for (const [pkg, items] of checked.dropped) {
    // A repo's commit holds the workspace's edits: what it dropped, git
    // dropped. Not when it takes a package over: its forks are not in it yet.
    if (door === "repo" && !takeOver) {
      for (const item of items) out.push({ pkg, item, go: true });
      continue;
    }
    const shipped = members.find((m) => m.info.manifest.package === pkg)?.info.items ?? [];
    const forkedStep =
      items.some((i) => i.kind === "step" && !i.helper && i.modified) ||
      shipped.some((i) => i.kind === "step" && !isHelper(i) && ["modified", "diverge"].includes(checked.plan.get(keyOf(i))?.action ?? ""));
    for (const item of items) {
      if (item.kind === "concept" && item.modified !== false) {
        out.push({ pkg, item, go: false, reason: item.modified ? "edited here" : "its file is not in the package cache, so an edit cannot be told apart" });
      } else if (item.modified) out.push({ pkg, item, go: false, reason: "modified here (a fork)" });
      else if (item.helper && forkedStep) out.push({ pkg, item, go: false, reason: "a helper a forked step of the package may import" });
      else out.push({ pkg, item, go: true });
    }
  }
  return out;
}

/** The Concepts that go, by package. */
function groupBy(rs: Retirement[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of rs) out.set(r.pkg, [...(out.get(r.pkg) ?? []), r.item.name]);
  return out;
}

/** What a workflow's steps name that is neither here nor in the set: a step
 *  type, a literal `agentTools` grant, a `subflow` target. Templates and
 *  globs are read at run time. */
function namesIn(steps: Step[], knownStep: (type: string) => boolean, knownWorkflow: (name: string) => boolean): string[] {
  const out = new Set<string>();
  walkSteps(steps, (s) => {
    const type = baseType(s.type);
    if (!hasTemplates(type) && !knownStep(type)) out.add(`names the step ${type}, which is neither on this strut server nor in the packages`);
    const cfg = (s.config ?? {}) as Record<string, unknown>;
    for (const grant of Array.isArray(cfg["agentTools"]) ? (cfg["agentTools"] as unknown[]) : []) {
      if (typeof grant !== "string" || hasTemplates(grant) || grant.includes("*") || grant.startsWith("mcp/")) continue;
      if (!knownStep(baseType(grant))) out.add(`grants the step ${grant}, which is neither on this strut server nor in the packages`);
    }
    const wf = cfg["workflow"];
    if (s.type === "subflow" && typeof wf === "string" && !hasTemplates(wf) && !knownWorkflow(wf)) {
      out.add(`calls the workflow ${wf}, which is neither on this strut server nor in the packages`);
    }
  });
  return [...out];
}

/** The step types a contract's checks name that are not here or in the set. */
function checkTypes(claims: MemberClaims["claims"], knownStep: (type: string) => boolean): string[] {
  const out: string[] = [];
  for (const c of claims) for (const k of c.checks) if (k.type && !knownStep(baseType(k.type))) out.push(`a check of "${c.text}" runs the step ${k.type}, which is neither on this strut server nor in the packages`);
  return out;
}

/** Undo an install's writes: the names it published new (they were free)
 *  go; an item it updated points at the version that was active again,
 *  which the fold then reads as what is installed (the new version stays,
 *  inactive: no store deletes one version); the Concepts it made are
 *  retired by their stamps; then the registry as it was. */
async function takeBack(deps: PackageDeps, wrote: Wrote[], concepts: Map<string, Array<{ name: string; file: string }>>): Promise<void> {
  const repoint = async (w: Wrote & { previous: string }) => {
    if ((await activeVersion(deps, w.kind, w.name))?.label === w.previous) return;
    if (w.kind === "workflow") await deps.workspace.setActiveVersion(w.name, w.previous);
    else if (w.kind === "step") await deps.workspace.setActiveStepVersion(w.name, w.previous);
    else await deps.workspace.setActiveAppVersion(w.name, w.previous);
  };
  for (const w of [...wrote].reverse()) {
    const undo: Promise<unknown> =
      w.previous !== undefined
        ? repoint(w as Wrote & { previous: string })
        : w.kind === "workflow"
          ? deps.workspace.deleteWorkflow(w.name)
          : w.kind === "step"
            ? deps.workspace.deleteStep(w.name)
            : deps.apps
              ? deps.apps.delete(w.name)
              : deps.workspace.deleteApp(w.name);
    await undo.catch((err) => {
      console.warn(`[packages] could not take back the ${w.kind} ${w.name}:`, err instanceof Error ? err.message : err);
    });
  }
  const schema = concepts.size && deps.graph ? await deps.graph.schemas.schema("Concept").catch(() => undefined) : undefined;
  if (schema) for (const [pkg, pages] of concepts) await retireConcepts(deps.graph!, schema, { dir: "", prefix: conceptPrefix(pkg) }, pages);
  await deps.getRegistry().catch(() => undefined);
}

/** `requires` the deployment does not meet: secrets it cannot resolve to a
 *  value, an empty one counting as none (the installer's own included), binaries not on PATH, runtimes (none can be
 *  configured yet, §11.1), images that do not answer (plans/package-images.md §2). */
async function missingFor(deps: PackageDeps, members: Member[], actor: string | undefined): Promise<InstallResult["missing"]> {
  const secrets = new Set<string>();
  const binaries = new Set<string>();
  const runtimes = new Set<string>();
  const images: DeclaredImage[] = [];
  const view = actor && deps.secrets?.forPrincipal ? deps.secrets.forPrincipal(actor) : deps.secrets;
  const has = pathLookup(deps.path);
  for (const m of members) {
    const req = m.info.manifest.requires ?? {};
    for (const name of req.secrets ?? []) if (!hasValue(await secretFor(view, m.info.manifest.package, name).catch(() => undefined))) secrets.add(name);
    const lacked = await lackedTools(req, has);
    for (const bin of lacked.binaries) binaries.add(bin);
    for (const r of lacked.runtimes) runtimes.add(r);
    images.push(...(req.images ?? []));
  }
  const lackedImages = deps.imagesMissing ? await deps.imagesMissing(images) : images.map((i) => i.name);
  return { secrets: [...secrets].sort(), binaries: [...binaries].sort(), runtimes: [...runtimes].sort(), images: [...new Set(lackedImages)].sort() };
}

export interface UninstallResult {
  package: string;
  /** What went: the items still as the package installed them, and
   *  (`claims`, named by the package) what its claim sets said. */
  removed: Array<{ kind: PackageItem["kind"] | "claims"; name: string }>;
  /** What stayed, and why: a fork or an edited page is the person's work. */
  kept: Array<{ kind: PackageItem["kind"] | "claims"; name: string; reason: string }>;
}

/**
 * Uninstall: every name of the package whose active version is still the
 * one the install put there goes — the versions (soft on a graph), never the
 * runs, evidence or jobs, so history keeps the name it ran under — and every
 * untouched Concept is retired. A fork, an edited page, and the helpers
 * while a forked step of the package stays (it may import them) are kept and
 * listed. `busy` names a workflow with a run in flight, which refuses the
 * whole uninstall; `forget` drops a deleted workflow's schedules. A package
 * the distro installed is removed only through the distro's `door`, which a
 * person has once the subscription that brought it is gone.
 */
export async function uninstallPackage(
  deps: PackageDeps,
  pkg: string,
  opts: { busy?(workflow: string): boolean; forget?(workflow: string): Promise<void>; door?: PackageDoor } = {},
): Promise<UninstallResult> {
  const p = (await listInstalledPackages(deps)).find((x) => x.package === pkg);
  if (!p) throw new Error(`package_not_installed: ${pkg} is not installed here`);
  if (p.door === "distro" && opts.door !== "distro") throw new Error(`package_distro_owned: ${pkg} was installed here by the distro, which updates and removes it`);
  const forkedStep = p.items.some((i) => i.kind === "step" && !i.helper && i.modified);
  const result: UninstallResult = { package: pkg, removed: [], kept: [] };
  const go = p.items.filter((i) => {
    if (i.kind === "concept") return false;
    if (i.modified) result.kept.push({ kind: i.kind, name: i.name, reason: "modified here (a fork)" });
    else if (i.helper && forkedStep) result.kept.push({ kind: i.kind, name: i.name, reason: "a helper a forked step of the package may import" });
    else return true;
    return false;
  });
  const busy = go.filter((i) => i.kind === "workflow" && opts.busy?.(i.name));
  if (busy.length) throw new Error(`package_busy: ${busy.map((i) => i.name).join(", ")} has a run in flight — cancel it first`);
  for (const i of go) {
    if (i.kind === "workflow") {
      await opts.forget?.(i.name);
      await deps.workspace.deleteWorkflow(i.name);
    } else if (i.kind === "app") await (deps.apps ? deps.apps.delete(i.name) : deps.workspace.deleteApp(i.name));
    else await deps.workspace.deleteStep(i.name);
    result.removed.push({ kind: i.kind, name: i.name });
  }
  const pages = p.items.filter((i) => i.kind === "concept");
  if (pages.length && deps.graph) {
    const schema = await deps.graph.schemas.schema("Concept");
    const files = new Map((await packageConcepts(deps.graph, pkg)).map((c) => [c.name, c.file]));
    const retire: Array<{ name: string; file: string }> = [];
    for (const i of pages) {
      if (i.modified === false && files.has(i.name)) retire.push({ name: i.name, file: files.get(i.name)! });
      else result.kept.push({ kind: "concept", name: i.name, reason: i.modified ? "edited here" : "its file is not in the package cache, so an edit cannot be told apart" });
    }
    const held = schema ? await heldPages(deps.graph, schema, retire.map((r) => r.name)) : new Map<string, string>();
    for (const [name, under] of held) result.kept.push({ kind: "concept", name, reason: keptFor(under) });
    retire.splice(0, retire.length, ...retire.filter((r) => !held.has(r.name)));
    const retired = schema ? new Set(await retireConcepts(deps.graph, schema, { dir: "", prefix: conceptPrefix(pkg) }, retire)) : new Set<string>();
    for (const name of pages.map((i) => i.name).filter((n) => retired.has(n))) result.removed.push({ kind: "concept", name });
  }
  // What its claim sets said about other workflows is retired (their evidence stays with them).
  if (p.claims) {
    const unsaid = await deps.claimSets?.([], pkg);
    if (unsaid?.length) result.kept.push({ kind: "claims", name: pkg, reason: unsaid.join("; ") });
    else result.removed.push({ kind: "claims", name: pkg });
  }
  // Its graph types stay (a type is never removed: nodes may be of it); they
  // stop carrying its stamp, so it is no longer listed for them.
  if (deps.graph) {
    const types = (await packageTypeStamps(deps.graph)).filter((t) => t.stamps.some((s) => s.package === pkg)).map((t) => t.type);
    for (const name of types) result.kept.push({ kind: "type", name, reason: "a graph type stays: nodes may be of it" });
    if (types.length) await stampPackageTypes(deps.graph, [{ package: pkg, types: [] }]);
  }
  return result;
}

/** Why a page that would go stays: a page that is not going hangs under it. */
const keptFor = (under: string) => `${under} hangs under it and stays, so it stays too`;

/**
 * The pages among `names` that must stay although they would go: one with a
 * page under it (`PARENT_OF`) that is not going — a page this strut added
 * under the package's root, a page of the package kept as edited — and,
 * through it, every page above one that stays. Retiring a page deletes its
 * edges, which would leave those pages with no parent. Name → the page
 * under it that holds it.
 */
async function heldPages(graph: GraphBackend, schema: NodeSchema, names: readonly string[]): Promise<Map<string, string>> {
  const children = new Map<string, string[]>();
  const found = await findConcepts(graph, schema, names);
  const live = names.flatMap((name) => {
    const node = found.get(name);
    return node && !node.deleted ? [{ name, ref_id: node.ref_id }] : [];
  });
  // The pages' own names are known; a child of another's is read on its own.
  const nameOf = new Map(live.map((p) => [p.ref_id, p.name]));
  await graph.tx(async (tx) => {
    const edges = await graph.edgeEngine.liveEdgesOfMany(tx, live.map((p) => p.ref_id), "PARENT_OF", true);
    for (const { name, ref_id } of live) {
      const under: string[] = [];
      for (const e of edges.get(ref_id)?.edges ?? []) {
        const known = nameOf.get(e.other);
        if (known !== undefined) {
          under.push(known);
          continue;
        }
        const r = await graph.nodeEngine.readRaw(tx, e.other);
        if (r && r.props["deleted_at"] == null && r.props["is_deleted"] !== true) under.push(typeof r.props["name"] === "string" ? r.props["name"] : r.ref_id);
      }
      children.set(name, under);
    }
  });
  const going = new Set(children.keys());
  const held = new Map<string, string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const name of going) {
      const stays = children.get(name)!.find((c) => !going.has(c));
      if (stays === undefined) continue;
      going.delete(name);
      held.set(name, stays);
      changed = true;
    }
  }
  return held;
}
