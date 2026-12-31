/**
 * What is INSTALLED (plans/marketplace.md §3): a FOLD over the workspace,
 * never a store. A workflow, step or app version that a package wrote
 * carries `upstream` and the door that wrote it (`source: "install"`, or
 * `"distro"`); a Concept a package wrote carries the stamp
 * `pkg/<package>/<file>@<hash>`. Grouped by package, each item says which
 * version the package put there and whether the active one is the
 * package's — `modified` is a fork (a version this strut wrote), which an
 * update never activates over and an uninstall leaves in place.
 *
 * A Concept has no versions: whether it was edited is its text against the
 * file it came from, read from the package's directory in the cache
 * (`<dataDir>/packages/sha256-…/`, kept since the install).
 */
import { access, constants, readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { delimiter, join } from "node:path";
import type { GraphBackend } from "../graph/backend.js";
import type { GitHost } from "../git-hosts.js";
import type { ProvidesHuman } from "../human-provider.js";
import type { ProvidesJourney } from "../journeys/package-seed.js";
import { conceptEdited, declaredAttributes, parseConceptFile } from "../concept-seed.js";
import { loadYaml } from "../yaml.js";
import {
  packagePrefixOf,
  versionLabelOrder,
  type Upstream,
  type VersionSource,
  type WorkspaceStore,
} from "../workspace.js";
import type { PackageCache } from "./cache.js";
import type { PackageChange } from "./pushes.js";
import { MANIFEST_FILE, PACKAGE_DIGEST, PACKAGE_NAME, type DeclaredImage } from "./format.js";
import { ClaimsReader } from "../graph/claims.js";
import { packageTypeStamps, type TypeStamp } from "./graph-types.js";
import { perFolder } from "../folder-maps.js";

/** The stamp prefix of a package's Concepts (`seedConcepts`' set prefix). */
export const conceptPrefix = (pkg: string): string => `pkg/${pkg}/`;

export interface InstalledItem {
  kind: "workflow" | "step" | "app" | "concept";
  name: string;
  /** A `_` step file: published with its namespace, never registered. */
  helper?: true;
  /** The version the install published (a workflow's, step's or app's). */
  installed?: string;
  /** The active version (a workflow's, step's or app's). */
  active?: string;
  /** The active version is not the installed one — a fork — or a Concept's
   *  text is no longer its file's. Absent when that cannot be told: a
   *  Concept whose file the cache no longer holds. */
  modified?: boolean;
}

export interface InstalledPackage {
  package: string;
  /** Read off the install's version records (for a package of graph types
   *  alone, the stamps on its types); for a package of Concepts alone, off
   *  its directory in the cache when it is there. */
  version?: string;
  digest?: string;
  source?: { ref: string; url?: string };
  /** The commit a `git+` ref resolved at that release. */
  commit?: string;
  /** What its steps may read (the fence, src/packages/fence.ts):
   *  `requires.secrets` and `requires.optional` together. */
  secrets?: string[];
  /** `requires.optional`: those of `secrets` its steps read only when set,
   *  which neither an install nor a subscription's gate asks for — what a
   *  host leaves out when it offers to set the secrets a package needs.
   *  Absent when there are none, and for a release installed before
   *  2026-11-21, until another release of the package goes in. */
  optional?: string[];
  /** `requires.git`: its steps read the run's token for a repository's
   *  host themselves (`secrets.git`, src/packages/fence.ts). */
  git?: true;
  /** `requires.pay`: its steps record what people earn here
   *  (`ctx.services.pay`, src/payments/package-pay.ts). */
  pay?: true;
  /** `requires.invites`: its steps invite people to its own pages
   *  (`ctx.services.invites`, src/payments/package-invites.ts). */
  invites?: true;
  /** `requires.sphinx`: its steps send as Support on its own Workers app's
   *  calls and runs (`ctx.services.sphinx`, src/packages/fence.ts). */
  sphinx?: true;
  /** `requires.peers`: its steps manage box peer records and mint app-scoped
   *  peer tokens for its own non-admin apps, or for every non-admin app to
   *  its publisher (`ctx.services.peers`, src/packages/fence.ts). */
  peers?: true;
  /** What it provides (`provides` in its `strut.yaml`): `secrets`, the ones
   *  its steps manage — a person's own value, and on an admin's call from
   *  its own `admin: true` app the deployment's (src/packages/fence.ts);
   *  `git`, the hosts a token it holds serves (src/git-hosts.ts); `human`,
   *  its steps that answer the `human` step (src/human-provider.ts);
   *  `journey`, the steps that set it up on a journey's copy
   *  (src/journeys/package-seed.ts). */
  provides?: { secrets?: string[]; git?: GitHost[]; human?: ProvidesHuman; worker?: string[]; journey?: ProvidesJourney; cleanup?: string };
  /** `calls` in its `strut.yaml`: what a group call on the box records
   *  onto — `kind`, the scribe's job kind (a Concept page of the package),
   *  and `app`, what Jamie's screen shows, by its full name
   *  (`stadeum/canvas/canvas`). Voice records onto every package that has
   *  it. Absent when it has none, and once the package no longer holds
   *  its own (`holdsItsOwn`: uninstalled, a fork kept). */
  calls?: { kind: string; app: string };
  /** The graph types its release declares (`graph/*.yaml`, `upstream.graphTypes`):
   *  what the node-claims fence reads. For a package of graph types alone
   *  (no `items` of those kinds), the types that carry its stamp
   *  (graph-types.ts `stampPackageTypes`). Absent for a release installed
   *  before they were recorded (read off the cache then, src/packages/fence.ts
   *  `graphTypesResolver`). */
  graphTypes?: string[];
  /** `private.domains` in its `strut.yaml`: the graph domains it keeps to
   *  itself (src/graph/scope.ts `PrivateDomains`). */
  privateDomains?: string[];
  /** How many claims its claim sets (`claims/*.yaml`) hold here, about
   *  workflows it does not ship (src/trials.ts `claimSets`). A package of
   *  claim sets alone (a task set) is known by them: it publishes nothing. */
  claims?: number;
  /** `GET /packages`'s (`withMissing`): what it requires that this server
   *  lacks, read as an install's `missing` reads it. `secrets`: the
   *  required ones (`secrets` less `optional`) the deployment has no value
   *  for — its store, then strut's environment, as a subscription's gate
   *  reads them too; what a host offers an admin to set, never one strut
   *  takes from its environment. `binaries`: `requires.binaries` not on the
   *  server's PATH; `runtimes`: every one of `requires.runtimes`, since none
   *  can be configured yet. Each of those two a sorted list, empty when
   *  nothing is missing, and absent when the cache no longer holds the
   *  package's `strut.yaml`. `missing` is absent when strut keeps no secrets
   *  capability, and for a package that reads none (`secrets` absent).
   *  `images`: the names of `images` that do not answer on strut's network
   *  (src/packages/images.ts), present when it declares any. */
  missing?: { secrets: string[]; binaries?: string[]; runtimes?: string[]; images?: string[] };
  /** `requires.images`, as its `strut.yaml` declares them
   *  (plans/package-images.md §1): what a host that can run a container
   *  offers an admin to add. Read with `missing`, and absent when it
   *  declares none. */
  images?: DeclaredImage[];
  /** Which door wrote it: a person's install, or the distro, whose package
   *  only the distro updates or removes (plans/marketplace.md §12). Absent
   *  for a package of Concepts alone, which records no door. */
  door?: PackageDoor;
  items: InstalledItem[];
  /** `GET /packages`'s, for a TEAM's package (one a subscription follows
   *  from a peer's `main`; plans/private-registry.md §3): the peer its
   *  people push it to and the subscription, and what is edited, new, set
   *  aside and locked here (src/packages/pushes.ts). */
  team?: { peer: string; subscription: string };
  changes?: PackageChange[];
  /** `GET /packages`'s: where the package is kept, where its newest version
   *  is and where a change to it goes (package-homes §1). */
  home?: PackageHome;
}

/** Where a package is kept (package-homes §1): this box's own catalog, whose
 *  Commit… releases it here; a git repository, opened here or followed from
 *  a branch; another strut this box links to (a team's); or its publisher,
 *  the store or a catalog at an address, where it is never changed. */
export type PackageHome = { here: true } | { repository: string } | { peer: string } | { publisher: string; url?: string };

/** The doors that write a package's versions: a person's install (`POST
 *  /packages/install`), the operator's distro, which applies a release
 *  with no ask and updates (§12, §12.1), or a repo this strut works on as a
 *  git checkout, whose commits it applies (app-repos.md §3; ./repos.ts). */
export type PackageDoor = Extract<VersionSource, "install" | "distro" | "repo">;
const PACKAGE_DOORS: readonly VersionSource[] = ["install", "distro", "repo"];

export interface InstalledDeps {
  workspace: WorkspaceStore;
  cache: PackageCache;
  graph?: GraphBackend;
}

interface VersionRecord {
  createdAt?: string;
  source?: VersionSource;
  upstream?: Upstream;
}

/** Does the package still give this box anything: is something of it its
 *  OWN here — a workflow, step or app whose active version it wrote? An
 *  uninstall that keeps a fork leaves only forks (and the helpers they
 *  import), which are this box's own work: it no longer grants the job
 *  agent its steps (src/job-seed.ts) nor runs its schedules
 *  (./schedules.ts). */
export const holdsItsOwn = (p: InstalledPackage): boolean => !!p.digest && p.items.some((i) => i.kind !== "concept" && !i.helper && !i.modified);

/** A version the package wrote, through either of its doors. */
export const byPackage = (v: VersionRecord | undefined): boolean => !!v?.upstream && !!v.source && PACKAGE_DOORS.includes(v.source);

/** When a package's door last wrote this version or stamped it the
 *  release's (`upstream.at`); for a version from before doors recorded
 *  that, when it was written. */
const doorAt = (v: VersionRecord): string => v.upstream?.at ?? v.createdAt ?? "";

/** The version the package put there: the ACTIVE one when the package wrote
 *  it — so an update that was taken back, or an older release a person made
 *  active again, reads as what is running — else the one its door wrote or
 *  stamped last, the higher label on a tie (the release a fork has not
 *  taken; a branch moved back stamps the older release's version, writing
 *  none), else (a record from before steps kept their door) the oldest that
 *  names a package. */
function installedVersion(versions: Record<string, VersionRecord>, active: string): string | undefined {
  if (byPackage(versions[active])) return active;
  const labels = Object.keys(versions).sort(versionLabelOrder);
  let last: string | undefined;
  for (const l of labels) if (byPackage(versions[l]) && (!last || doorAt(versions[l]!) >= doorAt(versions[last]!))) last = l;
  return last ?? labels.find((l) => versions[l]!.upstream);
}

/** A secret has a value: not unset and not empty. Compose hands strut an
 *  unset setting as `""` (`PODS_URL: ${PODS_URL:-}`), which is no value. */
export const hasValue = (v: string | undefined): v is string => v !== undefined && v !== "";

/** Is `bin` an executable in one of `path`'s directories? */
export async function onPath(bin: string, path: string | undefined): Promise<boolean> {
  for (const dir of (path ?? "").split(delimiter).filter(Boolean)) {
    try {
      await access(join(dir, bin), constants.X_OK);
      return true;
    } catch {
      // not in this one
    }
  }
  return false;
}

/** `requires.binaries` and `requires.runtimes` this server lacks, each
 *  sorted: a binary `has` does not find, and every runtime, since none can
 *  be configured yet (§11.1). An install's `missing` and `GET /packages`
 *  both read them here. */
export async function lackedTools(
  requires: { binaries?: readonly string[]; runtimes?: ReadonlyArray<{ name: string }> } | undefined,
  has: (bin: string) => Promise<boolean>,
): Promise<{ binaries: string[]; runtimes: string[] }> {
  const binaries: string[] = [];
  for (const bin of requires?.binaries ?? []) if (!(await has(bin))) binaries.push(bin);
  return { binaries: binaries.sort(), runtimes: (requires?.runtimes ?? []).map((r) => r.name).sort() };
}

/** `onPath` over PATH as the server's children see it, asked once per
 *  binary however many packages require it. */
export function pathLookup(path: string | undefined): (bin: string) => Promise<boolean> {
  const seen = new Map<string, Promise<boolean>>();
  return (bin) => {
    let found = seen.get(bin);
    if (!found) seen.set(bin, (found = onPath(bin, path)));
    return found;
  };
}

type ToolsRequired = { binaries: string[]; runtimes: Array<{ name: string }>; images: DeclaredImage[] };
/** By the `strut.yaml`'s path: a digest's directory never changes. */
const toolsRead = perFolder("installed.toolsRead", new Map<string, ToolsRequired>());

/** `requires.binaries`, `requires.runtimes` and `requires.images` off the
 *  package's `strut.yaml` in the cache: that file alone, never the tree's hash, read
 *  once per digest, as `GET /packages` asks for every package on every
 *  call. Undefined when the cache does not hold it. */
async function toolsRequired(cache: PackageCache, digest: string): Promise<ToolsRequired | undefined> {
  if (!PACKAGE_DIGEST.test(digest)) return undefined;
  const file = join(cache.dirOf(digest), MANIFEST_FILE);
  const known = toolsRead.get(file);
  if (known) return known;
  const tools = await readRequired(file);
  if (tools) toolsRead.set(file, tools);
  return tools;
}

/** The same off the file itself, every time. */
async function readRequired(file: string): Promise<ToolsRequired | undefined> {
  const text = await readText(file);
  if (text === undefined) return undefined;
  let requires: { binaries?: unknown; runtimes?: unknown; images?: unknown } | undefined;
  try {
    requires = (loadYaml(text) as { requires?: typeof requires } | undefined)?.requires;
  } catch {
    return undefined;
  }
  // What an install checked (format.ts): binaries a list of names, runtimes of { name }, images of { name, image, … }.
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  const isName = (v: unknown): v is string => typeof v === "string";
  const tools = {
    binaries: list(requires?.binaries).filter(isName),
    runtimes: list(requires?.runtimes).map((r) => (r as { name?: unknown } | null)?.name).filter(isName).map((name) => ({ name })),
    images: list(requires?.images).filter((i): i is DeclaredImage => isName((i as { name?: unknown } | null)?.name) && isName((i as { image?: unknown }).image)),
  };
  return tools;
}

/** `requires.images` of the release whose digest this is, off its
 *  `strut.yaml` in the cache: empty when it declares none or the cache no
 *  longer holds it. Read apart from `GET /packages`' memo, which keeps
 *  only what a listing read. */
export async function imagesOf(cache: PackageCache, digest: string | undefined): Promise<DeclaredImage[]> {
  if (!digest || !PACKAGE_DIGEST.test(digest)) return [];
  return (await readRequired(join(cache.dirOf(digest), MANIFEST_FILE)))?.images ?? [];
}

export interface MissingDeps {
  /** The deployment's secrets capability: its store, then strut's environment. */
  get: ((name: string) => Promise<string | undefined>) | undefined;
  /** A package's own value (src/package-secrets.ts), which its steps read first. */
  own?: (pkg: string, name: string) => Promise<string | undefined>;
  /** Where each package's `strut.yaml` is read. */
  cache: PackageCache;
  /** PATH as the server's children see it. */
  path: string | undefined;
  /** Of these images, the names that do not answer (src/packages/images.ts);
   *  without it, every one. */
  imagesMissing?: (images: readonly DeclaredImage[]) => Promise<string[]>;
}

/** Each package with its `missing` (`InstalledPackage.missing`): the
 *  secrets it requires that `get` has no value for, and the binaries and
 *  runtimes it requires that this server lacks. Unchanged without a `get`. */
export async function withMissing(packages: InstalledPackage[], deps: MissingDeps): Promise<InstalledPackage[]> {
  const { get } = deps;
  if (!get) return packages;
  const known = new Map<string, boolean>();
  const set = async (name: string) => {
    if (!known.has(name)) known.set(name, hasValue(await get(name).catch(() => undefined)));
    return known.get(name)!;
  };
  const has = pathLookup(deps.path);
  const out: InstalledPackage[] = [];
  for (const p of packages) {
    // A package of Concepts alone reads no secret: nothing to report.
    if (!p.secrets) {
      out.push(p);
      continue;
    }
    const required = p.secrets.filter((s) => !p.optional?.includes(s));
    const secrets: string[] = [];
    for (const name of required) if (!hasValue(await deps.own?.(p.package, name).catch(() => undefined)) && !(await set(name))) secrets.push(name);
    const tools = p.digest ? await toolsRequired(deps.cache, p.digest) : undefined;
    const images = tools?.images ?? [];
    const lackedImages = !images.length ? undefined : deps.imagesMissing ? await deps.imagesMissing(images) : images.map((i) => i.name).sort();
    out.push({
      ...p,
      ...(images.length ? { images } : {}),
      missing: { secrets, ...(tools ? await lackedTools(tools, has) : {}), ...(lackedImages ? { images: lackedImages } : {}) },
    });
  }
  return out;
}

/** Every installed package, sorted by name, its items by kind then name. */
export async function listInstalledPackages(deps: InstalledDeps): Promise<InstalledPackage[]> {
  const packages = new Map<string, InstalledPackage>();
  /** When the package's release, as `packages` has it, went in (`doorAt`). */
  const releasedAt = new Map<string, string>();
  const entry = (name: string): InstalledPackage => {
    let p = packages.get(name);
    if (!p) packages.set(name, (p = { package: name, items: [] }));
    return p;
  };
  const note = (kind: "workflow" | "step" | "app", name: string, versions: Record<string, VersionRecord>, active: string) => {
    const installed = installedVersion(versions, active);
    const upstream = installed ? versions[installed]!.upstream : undefined;
    // An item is its package's only under its prefix.
    if (!installed || !upstream || packagePrefixOf(name) !== upstream.package) return;
    const p = entry(upstream.package);
    // The package is at the release its installed version written or
    // stamped last came from: an item the release dropped and a fork kept
    // still names the release before.
    const at = doorAt(versions[installed]!);
    if (!p.digest || at > (releasedAt.get(upstream.package) ?? "")) {
      releasedAt.set(upstream.package, at);
      const source = versions[installed]!.source;
      const door: PackageDoor = source === "distro" || source === "repo" ? source : "install";
      Object.assign(p, { version: upstream.version, digest: upstream.digest, source: upstream.source, ...(upstream.commit ? { commit: upstream.commit } : {}), secrets: upstream.secrets, ...(upstream.optional ? { optional: upstream.optional } : {}), ...(upstream.git ? { git: true } : {}), ...(upstream.pay ? { pay: true } : {}), ...(upstream.invites ? { invites: true } : {}), ...(upstream.sphinx ? { sphinx: true } : {}), ...(upstream.peers ? { peers: true } : {}), ...(upstream.provides ? { provides: upstream.provides } : {}), ...(upstream.calls ? { calls: upstream.calls } : {}), ...(upstream.graphTypes ? { graphTypes: upstream.graphTypes } : {}), ...(upstream.privateDomains ? { privateDomains: upstream.privateDomains } : {}), door });
      if (!upstream.commit) delete p.commit;
      if (!upstream.optional) delete p.optional;
      if (!upstream.git) delete p.git;
      if (!upstream.pay) delete p.pay;
      if (!upstream.invites) delete p.invites;
      if (!upstream.sphinx) delete p.sphinx;
      if (!upstream.peers) delete p.peers;
      if (!upstream.provides) delete p.provides;
      if (!upstream.calls) delete p.calls;
      if (!upstream.graphTypes) delete p.graphTypes;
      if (!upstream.privateDomains) delete p.privateDomains;
    }
    const helper = kind === "step" && name.split("/").pop()!.startsWith("_");
    p.items.push({ kind, name, ...(helper ? { helper: true as const } : {}), installed, active, modified: active !== installed });
  };

  // Every record in one read each, never one per item: on a graph each
  // read is a round trip, and a box holds hundreds of packaged items.
  const workflows = await deps.workspace.listWorkflowMetadata();
  for (const name of Object.keys(workflows).sort()) {
    if (packagePrefixOf(name)) note("workflow", name, workflows[name]!.versions, workflows[name]!.active);
  }
  // Every custom step with an active version, helpers included (the listing leaves helpers out).
  const steps = await deps.workspace.listStepMetadata();
  for (const type of Object.keys(await deps.workspace.getActiveStepHashes())) {
    const meta = steps[type];
    if (meta && packagePrefixOf(type)) note("step", type, meta.versions, meta.active);
  }
  for (const a of await deps.workspace.listApps()) {
    if (!packagePrefixOf(a.name)) continue;
    const rec = await deps.workspace.getApp(a.name);
    if (rec) note("app", a.name, rec.versions, rec.active);
  }
  const concepts = await packageConcepts(deps.graph);
  const schema = concepts.length ? await deps.graph!.schemas.schema("Concept") : undefined;
  for (const c of concepts) {
    const p = entry(c.package);
    if (!p.digest) await fromCache(deps.cache, p, c);
    const text = p.digest ? await readText(join(deps.cache.dirOf(p.digest), "concepts", c.file)) : undefined;
    // The file this node was stamped from is the one at that digest only when the hashes agree.
    const file = text !== undefined && conceptHash(text) === c.hash ? parseConceptFile(c.file, text, conceptPrefix(c.package)) : undefined;
    // An attribute this graph does not declare was never written: not an edit.
    const page = file && schema ? { ...file, attributes: declaredAttributes(schema, file.attributes).kept } : file;
    p.items.push({ kind: "concept", name: c.name, ...(page ? { modified: conceptEdited(c.props, page) } : {}) });
  }
  // A package of graph types alone has no version record: the stamp an
  // install puts on each of its types says what one would (graph-types.ts
  // `stampPackageTypes`). Its release is the newest stamp's; its types, the
  // ones that carry that release.
  const stamps = await packageTypeStamps(deps.graph);
  const stamped = new Map<string, { stamp: TypeStamp; types: string[] }>();
  for (const t of stamps) {
    for (const s of t.stamps) {
      const seen = stamped.get(s.package);
      if (!seen || s.at > seen.stamp.at) stamped.set(s.package, { stamp: s, types: [] });
    }
  }
  for (const t of stamps) {
    for (const s of t.stamps) if (stamped.get(s.package)?.stamp.digest === s.digest) stamped.get(s.package)!.types.push(t.type);
  }
  for (const [pkg, { stamp, types }] of stamped) {
    const p = entry(pkg);
    if (!p.digest) Object.assign(p, { version: stamp.version, digest: stamp.digest, source: stamp.source, ...(stamp.commit ? { commit: stamp.commit } : {}), door: stamp.door });
    if (!p.graphTypes && p.digest === stamp.digest) p.graphTypes = types.sort();
  }

  // A package's claim sets publish nothing (src/trials.ts `claimSets`):
  // what it said about workflows it does not ship says it is here. With
  // nothing else to name its release, that is the newest one in the cache
  // whose sets carry every one of those sentences.
  for (const [pkg, said] of await claimSetSentences(deps.graph)) {
    const p = entry(pkg);
    p.claims = said.size;
    if (!p.digest) await setsFromCache(deps.cache, p, said);
  }

  const kinds = ["workflow", "step", "app", "concept"];
  return [...packages.values()]
    .map((p) => {
      const out = { ...p, items: p.items.sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || a.name.localeCompare(b.name)) };
      // A package that left only forks records nothing: its kind's page may be gone.
      if (out.calls && !holdsItsOwn(out)) delete out.calls;
      return out;
    })
    .sort((a, b) => a.package.localeCompare(b.package));
}

export interface PackageConcept {
  package: string;
  /** `concepts/<file>` in the package. */
  file: string;
  /** The first 12 hex of the file's sha256, as the stamp carries it. */
  hash: string;
  name: string;
  ref_id: string;
  /** The node's attributes (`description`, `docs`, …): every one its type declares. */
  props: Record<string, unknown>;
}

/** Every live Concept a package wrote, read off its stamp. */
export async function packageConcepts(graph: GraphBackend | undefined, pkg?: string): Promise<PackageConcept[]> {
  if (!graph) return [];
  const d = graph.dialect;
  const declared = Object.keys((await graph.schemas.schema("Concept"))?.attributes ?? { description: "", docs: "" });
  const rows = await graph.query(
    `MATCH ${d.node("c", "Concept", { namespace: "$ns" })} WHERE ${d.live("c")} AND c.unique_source_id STARTS WITH $prefix
     RETURN ${d.project("c", [...new Set(["ref_id", "name", "unique_source_id", ...declared])])} AS p`,
    { ns: graph.namespace, prefix: pkg ? conceptPrefix(pkg) : "pkg/" },
  );
  const out: PackageConcept[] = [];
  for (const r of rows) {
    const p = r["p"] as Record<string, unknown>;
    const m = /^pkg\/([^/]+\/[^/]+)\/([^/]+)@([0-9a-f]+)$/.exec(String(p["unique_source_id"] ?? ""));
    if (!m) continue;
    out.push({
      package: m[1]!,
      file: m[2]!,
      hash: m[3]!,
      name: String(p["name"]),
      ref_id: String(p["ref_id"]),
      props: Object.fromEntries(Object.entries(p).filter(([, v]) => v != null)),
    });
  }
  return out;
}

/** A package of Concepts alone has no version record: its digest is the
 *  cached directory of that package whose page hashes to the stamp. */
async function fromCache(cache: PackageCache, p: InstalledPackage, c: PackageConcept): Promise<void> {
  let names: string[];
  try {
    names = await readdir(cache.root);
  } catch {
    return;
  }
  for (const n of names.sort()) {
    const digest = n.replace("-", ":");
    if (!PACKAGE_DIGEST.test(digest)) continue;
    const dir = cache.dirOf(digest);
    const manifest = await readText(join(dir, MANIFEST_FILE));
    let parsed: { package?: unknown; version?: unknown } | undefined;
    try {
      parsed = manifest === undefined ? undefined : (loadYaml(manifest) as typeof parsed);
    } catch {
      continue;
    }
    if (parsed?.package !== p.package) continue;
    const text = await readText(join(dir, "concepts", c.file));
    if (text === undefined || conceptHash(text) !== c.hash) continue;
    p.digest = digest;
    if (typeof parsed.version === "string") p.version = parsed.version;
    return;
  }
}

/** What each package's claim sets said here: by package, each claim as
 *  `<workflow>\n<sentence>`, about a workflow outside the package. */
async function claimSetSentences(graph: GraphBackend | undefined): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!graph) return out;
  const rows = await new ClaimsReader(graph).workflowClaimsBySpeaker({ includeSealed: true }).catch(() => []);
  for (const r of rows) {
    if (!PACKAGE_NAME.test(r.speaker) || r.workflow.startsWith(`${r.speaker}/`)) continue;
    const said = out.get(r.speaker) ?? new Set<string>();
    said.add(`${r.workflow}\n${r.claim.claim_text}`);
    out.set(r.speaker, said);
  }
  return out;
}

/** A package of claim sets alone: its digest is the cached directory of
 *  that package whose sets say every sentence it said, the highest version
 *  when more than one does. */
async function setsFromCache(cache: PackageCache, p: InstalledPackage, said: ReadonlySet<string>): Promise<void> {
  let names: string[];
  try {
    names = await readdir(cache.root);
  } catch {
    return;
  }
  let best: { digest: string; version?: string } | undefined;
  for (const n of names.sort()) {
    const digest = n.replace("-", ":");
    if (!PACKAGE_DIGEST.test(digest)) continue;
    const dir = cache.dirOf(digest);
    let parsed: { package?: unknown; version?: unknown } | undefined;
    try {
      const manifest = await readText(join(dir, MANIFEST_FILE));
      parsed = manifest === undefined ? undefined : (loadYaml(manifest) as typeof parsed);
    } catch {
      continue;
    }
    if (parsed?.package !== p.package) continue;
    const has = new Set<string>();
    for (const file of await yamlFilesUnder(join(dir, "claims"))) {
      try {
        const set = loadYaml(await readFile(file, "utf-8")) as { workflow?: unknown; claims?: Array<{ text?: unknown }> } | null;
        for (const c of set?.claims ?? []) if (typeof set?.workflow === "string" && typeof c?.text === "string") has.add(`${set.workflow}\n${c.text.trim()}`);
      } catch {
        // A set that does not read says nothing.
      }
    }
    if (![...said].every((x) => has.has(x))) continue;
    const version = typeof parsed.version === "string" ? parsed.version : undefined;
    if (!best || newerVersion(version, best.version)) best = { digest, ...(version ? { version } : {}) };
  }
  if (!best) return;
  p.digest = best.digest;
  if (best.version) p.version = best.version;
}

/** Every `.yaml` file under `dir`, at any depth; none when it is not there. */
async function yamlFilesUnder(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (e.isDirectory()) out.push(...(await yamlFilesUnder(join(dir, e.name))));
    else if (e.isFile() && e.name.endsWith(".yaml")) out.push(join(dir, e.name));
  }
  return out;
}

/** `a` is a later release than `b`: dotted numbers compared as numbers. */
const newerVersion = (a: string | undefined, b: string | undefined): boolean =>
  (a ?? "").localeCompare(b ?? "", undefined, { numeric: true }) > 0;

/** A page's hash as its stamp carries it (`stampOf`, concept-seed.ts). */
export const conceptHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return undefined;
  }
}
