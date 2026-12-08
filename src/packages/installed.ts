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
import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { GraphBackend } from "../graph/backend.js";
import type { GitHost } from "../git-hosts.js";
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
import { MANIFEST_FILE, PACKAGE_DIGEST } from "./format.js";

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
  /** Read off the install's version records; for a package of Concepts
   *  alone, off its directory in the cache when it is there. */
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
  /** What it provides (`provides` in its `strut.yaml`): `secrets`, the ones
   *  its steps manage — a person's own value, and on an admin's call from
   *  its own `admin: true` app the deployment's (src/packages/fence.ts);
   *  `git`, the hosts a token it holds serves (src/git-hosts.ts). */
  provides?: { secrets?: string[]; git?: GitHost[] };
  /** `calls` in its `strut.yaml`: what a group call on the box records
   *  onto — `kind`, the scribe's job kind (a Concept page of the package),
   *  and `app`, what Jamie's screen shows, by its full name
   *  (`stadeum/canvas/canvas`). Voice records onto every package that has
   *  it. Absent when it has none, and once the package no longer holds
   *  its own (`holdsItsOwn`: uninstalled, a fork kept). */
  calls?: { kind: string; app: string };
  /** `GET /packages`'s (`withMissingSecrets`): the secrets it requires
   *  (`secrets` less `optional`) that the deployment has no value for, read
   *  as an install's `missing` and a subscription's gate read them — the
   *  deployment's store, then strut's environment. What a host offers an
   *  admin to set; a value strut takes from its environment is never asked
   *  for. Absent when strut keeps no secrets capability, and for a package
   *  that reads none (`secrets` absent). */
  missing?: { secrets: string[] };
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
}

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

/** Each package with its `missing`: the secrets it requires that `get`
 *  (the deployment's secrets capability: its store, then strut's
 *  environment) has no value for. Unchanged without a `get`. */
export async function withMissingSecrets(packages: InstalledPackage[], get: ((name: string) => Promise<string | undefined>) | undefined): Promise<InstalledPackage[]> {
  if (!get) return packages;
  const known = new Map<string, boolean>();
  const set = async (name: string) => {
    if (!known.has(name)) known.set(name, hasValue(await get(name).catch(() => undefined)));
    return known.get(name)!;
  };
  const out: InstalledPackage[] = [];
  for (const p of packages) {
    // A package of Concepts alone reads no secret: nothing to report.
    if (!p.secrets) {
      out.push(p);
      continue;
    }
    const required = p.secrets.filter((s) => !p.optional?.includes(s));
    const missing: string[] = [];
    for (const name of required) if (!(await set(name))) missing.push(name);
    out.push({ ...p, missing: { secrets: missing } });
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
      Object.assign(p, { version: upstream.version, digest: upstream.digest, source: upstream.source, ...(upstream.commit ? { commit: upstream.commit } : {}), secrets: upstream.secrets, ...(upstream.optional ? { optional: upstream.optional } : {}), ...(upstream.git ? { git: true } : {}), ...(upstream.provides ? { provides: upstream.provides } : {}), ...(upstream.calls ? { calls: upstream.calls } : {}), door });
      if (!upstream.commit) delete p.commit;
      if (!upstream.optional) delete p.optional;
      if (!upstream.git) delete p.git;
      if (!upstream.provides) delete p.provides;
      if (!upstream.calls) delete p.calls;
    }
    const helper = kind === "step" && name.split("/").pop()!.startsWith("_");
    p.items.push({ kind, name, ...(helper ? { helper: true as const } : {}), installed, active, modified: active !== installed });
  };

  for (const w of await deps.workspace.listWorkflows()) {
    if (!packagePrefixOf(w.name)) continue;
    const meta = await deps.workspace.getWorkflowMetadata(w.name);
    if (meta) note("workflow", w.name, meta.versions, meta.active);
  }
  // Every custom step, helpers included (the listing leaves helpers out).
  for (const type of Object.keys(await deps.workspace.getActiveStepHashes())) {
    if (!packagePrefixOf(type)) continue;
    const meta = await deps.workspace.getStepMetadata(type);
    if (meta) note("step", type, meta.versions, meta.active);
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

/** A page's hash as its stamp carries it (`stampOf`, concept-seed.ts). */
export const conceptHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return undefined;
  }
}
