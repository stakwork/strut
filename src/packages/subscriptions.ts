/**
 * SUBSCRIPTIONS (plans/marketplace.md §12.1): this strut following another
 * strut's catalog — a fleet's central strut, its operator's — and applying
 * each release through the distro's door, with no ask: the publish there
 * was the accept.
 *
 * A subscription names the publisher's KEY, the strut that serves its
 * catalog (`url`, its base), a channel (or none: each package's newest
 * release not yanked) and a read token. The key is the trust: a catalog is
 * accepted only sealed by it, with a `seq` no lower than the last one
 * accepted (`readCard`, card.ts), so the connection carries no authority
 * and a stale or hostile server can serve nothing installable. The record
 * is the operator's to write (a full-scope `PUT`), kept in an encrypted
 * file beside `peers.json` since the token is a credential; what the sync
 * learned is kept beside the package cache.
 *
 * A SYNC fetches the catalog (`If-None-Match` on the one accepted), checks
 * it, fetches the archive of every release the channel holds — and of
 * every package one requires that the catalog lists — into the cache by
 * digest, and installs the whole set as one install through the distro's
 * door (§4's table, item by item). A package this subscription installed
 * that the channel no longer holds is uninstalled through the same door:
 * forks kept. One sync per subscription at a time; pings that arrive while
 * one runs are answered by one more run after it. What it could not apply
 * leaves the strut on the release it last applied, and says why.
 *
 * A subscription may name a PEER in place of `url` and `token`
 * (plans/private-registry.md §1): `{ peer, channel?, package?, key? }`, a
 * peer id on file here. The peer's record is the address, and the token
 * is the subscription's person's own for that peer, else the box's
 * (`peers.forPrincipal`), sent as a bearer to the peer's catalog and its
 * archives alone and never kept on the subscription. The key is read off
 * the peer's `GET /publisher` at the `PUT` and kept, so every later
 * catalog must be sealed by it as any subscription's is; a `PUT` that
 * names a key is refused when the peer's is another. `package`, on either
 * kind of catalog subscription, narrows it to that one package (and what
 * it requires that the catalog lists, as any release's requirements).
 *
 * A subscription may follow a git BRANCH instead (plans/followed-repos.md
 * §1): `{ ref }`, a `git+https://host/org/repo[@<branch>][#<folder>]`
 * ref, read as serve mode reads one, with the token for its host (the
 * secret that serves it, src/git-hosts.ts) — the branch fetched into
 * git/checkout's bare cache, the package at its commit read into the cache,
 * skipped while the commit is the one applied. The branch is the channel:
 * a commit whose package has the digest applied installs nothing, any other
 * goes in through the same door — an older one too, so a branch moved back
 * is a rollback. A tag or a commit has nothing to follow: a full sha is
 * refused at the `PUT`, a tag at the first sync. No publisher pings one, so
 * the publisher's ping leaves it alone (`syncAll({ git: false })`); the poll
 * and `POST /packages/subscriptions/:id/sync` read it.
 *
 * THE SECRETS GATE (plans/followed-repos.md §2): every sync, of either kind,
 * checks each package's `requires.secrets` against the deployment's secrets
 * (the capability, which falls back to strut's environment, as an install's
 * `missing` does). A package that lacks one WAITS: nothing of it is
 * installed, one this subscription installed earlier is uninstalled through
 * the distro's door (edits kept), and the subscription says `waiting: {
 * secrets }`. So does a package of the set that requires a waiting one. The
 * gate runs even when nothing moved, so a secret set (or removed) since the
 * last sync is acted on with no new release. A person's install is not
 * gated: its `missing` reports, and the person decides.
 *
 * A subscription a PERSON made is theirs (stadeum plans/software.md §5,
 * item 15): the `PUT`'s actor is recorded on it, never a field of its body.
 * Every release it applies installs as that person's own install would —
 * they own the workflows it adds, so its package's schedules run as them
 * (`runsAs`, workspace.ts) — a `git+` branch is read with their OWN secret
 * alone (`deps.own`; a deployment's token is never used for it), and the
 * gate reads what their runs would (theirs, then the deployment's, then
 * env). One nobody made (the operator's key, a boot or a distro
 * subscription) installs what nobody owns, reads the deployment's token,
 * and its schedules launch nothing until an admin gives their workflows an
 * owner. A later `PUT` by another person hands the subscription to them.
 *
 * A BUNDLE (stadeum plans/software.md §3.3; `bundle:` in strut.yaml,
 * ./format.ts) is one subscription that follows several packages. A `git+`
 * subscription whose branch holds a bundle follows each package it lists as
 * a PART: a `git+` subscription of its own in all but its record — id
 * `<id>/<repo name>-<8 hex>` (`partIdOf`, the same for the same repository
 * folder at any branch), the bundle's person, its own state file — synced
 * by the bundle's sync, one after another, each exactly as a subscription
 * to its ref alone would be: its own branch, its own secrets gate, its own
 * error, installed as `subscription:<part id>`. So a part moves when its
 * branch does, with no release of the bundle, and one that waits or fails
 * holds back no other. A release of the bundle that drops a part stops it as
 * `DELETE ?uninstall=1` stops a subscription: what it installed goes through
 * the distro's door, forks kept. A release that adds one starts it. Stopping
 * the bundle stops every part, by the one rule: with `uninstall`, everything
 * it brought goes (forks kept); without, it stays as it is, and nothing
 * follows it. The `GET` lists a bundle with its `parts`, each reported as a
 * subscription is, and its `packages`, `waiting` and `held` are its parts'.
 * A bundle never lists a bundle: such a part fails, saying so.
 *
 * A subscription may follow THIS box's own catalog (package-homes §2.3):
 * `{ here: true, package }`, one package on the box's latest (`main`, where
 * its own Commit… and its members' pushes land), read from the box's own
 * catalog and cache, never over a link. So the box that is a package's
 * home runs what lands there by the team's rules (`InstallOptions.team`), as
 * a teammate's machine does: a newer change wins, an edit here it replaced
 * is set aside, a lock keeps one. The box's own Commit… makes it; for a
 * package sent from elsewhere it is an admin's yes, once (the `PUT`).
 *
 * ONE PACKAGE, ONE SUBSCRIPTION. A package another subscription here holds
 * (`subscription:<id>` on it, a part's included) is left to it: this one
 * neither installs nor removes it, and says `held: [{ package, by }]` until
 * that one lets go — it is deleted, or drops the package — and takes it at
 * its next sync. One nobody follows — installed by hand, at boot, or by a
 * subscription since deleted — the first read of what a person follows
 * takes: it updates it through the distro's door from then on. A name a
 * LATER release lists (one more in a channel, a branch whose package was
 * renamed, one more part of a bundle) it takes only when nothing of that
 * name is here from somewhere else (`elsewhere`, below): otherwise that name
 * is `held` like the rest, `by` where the one here came from, and a branch's
 * own package stays as it was (`takes`). A package followed by its name is
 * taken whenever it comes.
 *
 * WHAT AN UPDATE MAY CHANGE (2026-12-24). A release may require another
 * package (`requires.packages`), and the distro's door updates one that is
 * here first. A catalog holds what its publisher put in it, under any name,
 * so an update changes a required package only when a subscription to the
 * same place brought it: one publisher's key, one repository folder (a
 * bundle's for every part), or this box's own catalog (`placeOf`), noted for
 * every package as it goes in (`Places`). One from anywhere else — a
 * person's install, a repo opened here, another publisher — or that nothing
 * is noted of (it came before this rule) is left alone, and the package
 * that needs another build of it is HELD at the release it is at (not
 * installed, when it is not here yet): `held: [{ package, by, for, digest }]`,
 * `for` the package not updated and `digest` the build it needs. The rest of
 * the set goes in. The next sync after that package goes (an edit an
 * uninstall kept is still of it), is at that build, or is followed from that
 * same place, brings the update.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeBaseUrl, peerIdProblem, type PeersCapability } from "../peers.js";
import type { ShellCapability } from "../capabilities.js";
import type { SecretStore } from "../secret-store.js";
import { archiveUrl, fetchArchive } from "./archive.js";
import { resolvePackage, type PackageCache, type ResolvedPackage } from "./cache.js";
import { branchRefProblem, parseGitRef, refSource, TOKEN_SECRET_GONE } from "./git-source.js";
import { strutGitSecret, type GitSecretOf } from "../git-hosts.js";
import { readCard, releaseFor, z32Decode, type Catalog, type CatalogRelease } from "./card.js";
import { PACKAGE_NAME, type PackageManifest } from "./format.js";
import { PackageKept, type InstallOptions, type InstallResult, type PackageDoor, type TeamInstall } from "./install.js";
import { hasValue, type InstalledPackage } from "./installed.js";
import { CHANNEL_NAME } from "./publisher.js";
import type { PublishedBy } from "../workspace.js";

/** The encrypted file subscriptions are kept in, beside `secrets.json`. */
export const SUBSCRIPTIONS_FILE = "subscriptions.json";
const PREFIX = "S_";
const keyFor = (id: string) => `${PREFIX}${Buffer.from(id, "utf8").toString("hex").toUpperCase()}`;
const idOf = (name: string) => Buffer.from(name.slice(PREFIX.length), "hex").toString("utf8");

/** What `source.ref` an installed package records when a subscription installed it. */
export const subscriptionRef = (id: string): string => `subscription:${id}`;
const SUBSCRIPTION_REF = "subscription:";
/** Beside the subscriptions' states (whose files are named in hex): where
 *  each package a subscription brought here came from (`placeOf`), what its
 *  releases required included, and which one brought it. Kept when that one
 *  is deleted: the package stays, and is still that place's. `ref` is what
 *  it was installed from, so a note tells of that install alone. It goes
 *  with the package, an edit an uninstall kept included (`forget`). */
const PLACES_FILE = "places.json";
type Places = Record<string, { place: string; by: string; ref?: string | undefined }>;
/** The subscription, or bundle part, that installed a package: what its `source.ref` names. */
const holderOf = (p: InstalledPackage): string | undefined => (p.source?.ref.startsWith(SUBSCRIPTION_REF) ? p.source.ref.slice(SUBSCRIPTION_REF.length) : undefined);

/** A bundle's part's id: `<bundle id>/<repo name>-<8 hex of the repository
 *  folder>` — the same at any branch, so a release that moves a part to
 *  another branch follows the same part. A `/` no subscription's own id has. */
export function partIdOf(bundle: string, ref: string): string {
  const parsed = parseGitRef(ref);
  if (typeof parsed === "string") throw new Error(`subscription_invalid: ${parsed}`);
  const name = parsed.repo.name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  return `${bundle}/${name}-${createHash("sha256").update(refSource(parsed)).digest("hex").slice(0, 8)}`;
}

/** A publisher's catalog (`key`, `url`, `channel?`, `token?`), the same
 *  through a peer (`peer`, `key` read off it), or a git branch (`ref`):
 *  one of them. */
export interface Subscription {
  /** The operator's name for what it follows (hive: the org's slug). */
  id: string;
  /** The publisher's key, z-base-32: the only catalog this one accepts. */
  key?: string;
  /** The base URL of the strut that serves the catalog. */
  url?: string;
  /** A peer id on file here, in place of `url` and `token`: its record is
   *  where the catalog is, and the person's token for it (else the box's)
   *  reads it. */
  peer?: string;
  /** A channel the catalog names (`stable`); none: each package's newest release not yanked. */
  channel?: string;
  /** One package of the catalog (`publisher/name`); none: every package the channel holds. */
  package?: string;
  /** The read token (`POST /publisher/tokens` there), sent as `?t=` to `url` alone. */
  token?: string;
  /** A git branch's package: `git+https://host/org/repo[@<branch>][#<folder>]`
   *  (no `@`: the remote's default branch). */
  ref?: string;
  /** This box's own catalog, in place of `url` or `peer`: `package` on its
   *  latest (`channel` is always `main`). */
  here?: true;
  /** The person who made it: the `PUT`'s actor, never a field of its body.
   *  What it installs is theirs, as their own install is; a `git+` branch
   *  is read with their own token alone. None: nobody's. */
  actor?: string;
}

/** A package of the release that did not go in because of one that is here. */
export interface HeldPackage {
  /** The package that is here and not this subscription's to change. */
  package: string;
  /** Whose it is: `subscription:<id>`, else where it was installed from. */
  by: string;
  /** The package of the release that needs another build of it, and stays as
   *  it is. Absent: the release's own `package`, which another subscription
   *  here holds, or which a later release added and is here from somewhere
   *  else. */
  for?: string;
  /** With `for`: the build it needs. */
  digest?: string;
}

export interface SubscriptionState {
  /** The last catalog accepted (§13's order: never back). */
  accepted?: { seq: number; digest: string; at: string };
  /** The release last applied here: a catalog's `seq` and digest, or for a
   *  `git+` ref the ref, the commit last read and its package's digest;
   *  `packages`, what of it went in (not what waits). A bundle's release
   *  installs nothing itself (`packages: []`): `bundle` is its name, its
   *  version and the refs it lists, each followed as a part. */
  applied?: {
    seq?: number;
    ref?: string;
    commit?: string;
    digest: string;
    at: string;
    packages: Array<{ package: string; version: string; digest: string }>;
    bundle?: { package: string; version: string; refs: string[] };
  };
  /** The last sync: when, and what stopped it. */
  checkedAt?: string;
  error?: string;
  /** The secrets a package of the release requires and this deployment has
   *  not set (for its person, theirs or the deployment's): it is not
   *  installed until the next sync after they are. */
  waiting?: { secrets: string[] };
  /** What of the release is left out for a package that is here: one
   *  another subscription holds (never installed twice), or one that needs
   *  another build of a package from somewhere else (`for`). */
  held?: HeldPackage[];
  /** The names of the last release it may take though a package of that name
   *  is here from somewhere else: every one its first read listed, then those
   *  it went on listing or put in itself. `"any"`: a person has pointed it at
   *  another channel or package since, so the next read is a first one. */
  takes?: string[] | "any";
  /** What the last apply said without failing (a removal it could not make, a claim that did not record). */
  warnings?: string[];
  /** A team's subscription (`followsTeam`; src/packages/pushes.ts): releases
   *  this strut pushed to the catalog it follows, not applied here yet. The
   *  sync that applies one sets nothing aside (`TeamInstall.own`): the
   *  edits here were made on top of it. The last 10. */
  pushed?: string[];
  /** A team's: the edits here a release replaced (`kind`, `name`, the
   *  edit's `version` in the item's version list — a Concept page has none —
   *  and when). Kept until the item is edited here again, or a push from
   *  here goes in. */
  setAside?: Array<{ kind: string; name: string; version?: string; at: string }>;
  /** A team's: the items locked here, `kind:name`. A locked edit stays
   *  active when a release changes the item. */
  locked?: string[];
  /** A team's: the edits here kept (locked) through a release that changed
   *  the item, `kind:name`. A push of one replaces the team's change. */
  behind?: string[];
}

export interface SubscriptionInfo extends Omit<Subscription, "token">, Omit<SubscriptionState, "takes"> {
  /** A catalog's at a `url`: whether it has a read token. */
  token?: boolean;
  /** A branch's: the secret that serves its host, which it is read with
   *  (src/git-hosts.ts). Absent when none serves it: read with no token. */
  tokenSecret?: string;
  /** Each package it installed, as the workspace has it now, and the items
   *  edited here. A bundle's: every part's. */
  packages: Array<{ package: string; version?: string; digest?: string; diverged: string[] }>;
  /** A bundle's: each package it lists, in its order, reported as a
   *  subscription to that ref alone is (its own `applied`, `waiting`,
   *  `held`, `error`, `packages`). Its `waiting` and `held` are theirs too. */
  parts?: SubscriptionInfo[];
}

export interface SyncOutcome {
  id: string;
  /** `applied`: a new release is in; `current`: nothing new; `waiting`: a
   *  package lacks a secret and is not here (the rest of the set may have
   *  gone in: `result`); `held`: a package is left out for one that is here
   *  (`HeldPackage`); `error`: see `error`. A bundle's is the most pressing of
   *  its own and its parts' (error, waiting, held, applied, current). */
  status: "applied" | "current" | "waiting" | "held" | "error";
  seq?: number;
  /** A `git+` ref's: the commit applied before, and the one the branch is at
   *  (absent when the read failed). */
  from?: string;
  to?: string;
  /** What stopped it (a bundle's: its own read, never a part's). */
  error?: string;
  /** With `waiting`: the secrets to set. */
  waiting?: { secrets: string[] };
  held?: HeldPackage[];
  result?: InstallResult;
  /** A bundle's: each part's outcome, in the bundle's order. */
  parts?: SyncOutcome[];
}

/** A TEAM's subscription: to a peer's `main`, the channel its members'
 *  pushes land on (`PUSH_CHANNEL`, ./pushes.ts), or to this box's own (the
 *  home's). What it installs follows the team's rules
 *  (`InstallOptions.team`, ./install.ts). */
export const followsTeam = (sub: Pick<Subscription, "peer" | "channel" | "here">): boolean => (sub.peer !== undefined || sub.here === true) && sub.channel === "main";

const STATUS_ORDER: Array<SyncOutcome["status"]> = ["current", "applied", "held", "waiting", "error"];
/** The most pressing of several outcomes' statuses. */
const pressing = (all: Array<SyncOutcome["status"]>): SyncOutcome["status"] => all.reduce((a, b) => (STATUS_ORDER.indexOf(b) > STATUS_ORDER.indexOf(a) ? b : a), "current");
/** What a gate left out, as a state or an outcome carries it. */
const leftOut = (w?: { secrets: string[] }, h?: HeldPackage[]) => ({ ...(w?.secrets.length ? { waiting: w } : {}), ...(h?.length ? { held: h } : {}) });

export interface SubscriptionsDeps {
  secrets: SecretStore;
  /** `<dataDir>/packages/subscriptions/`: each subscription's state and the catalog it accepted. */
  dir: string;
  cache: PackageCache;
  /** One install of the whole set, through the distro's door: `commit`, a
   *  `git+` ref's, goes on each version's upstream. */
  install(refs: Array<{ ref: string; digest: string; commit?: string }>, opts: { door: PackageDoor } & Pick<InstallOptions, "team" | "keep"> & PublishedBy): Promise<InstallResult>;
  uninstall(pkg: string, opts: { door: PackageDoor }): Promise<unknown>;
  installed(): Promise<InstalledPackage[]>;
  fetch?: typeof fetch;
  /** A `git+` ref's: where `repos/` (the bare caches) lives (default the
   *  cache's parent), and git's shell. */
  dataDir?: string;
  /** A secret by NAME as a run as `actor` reads it (theirs, then the
   *  deployment's, then strut's environment), or the deployment's with no
   *  actor: the gate's `requires.secrets`, and the token of a `git+` ref
   *  nobody subscribed to. Without it, every required secret is unset. */
  secret?(name: string, actor?: string): Promise<string | undefined>;
  /** A person's OWN secret by NAME, never the deployment's: the token a
   *  `git+` subscription they made is read with. Without it, none. */
  own?(actor: string, name: string): Promise<string | undefined>;
  /** Which secret serves a `git+` ref's host (src/git-hosts.ts): the box's
   *  map; default strut's own. */
  gitSecret?: GitSecretOf;
  /** A person's own machine (`STRUT_GIT_LOCAL`): with no token for the
   *  repository's host, git keeps this machine's own credentials. */
  gitLocal?: boolean;
  shell?: ShellCapability;
  /** The peers on file (src/peers.ts): a `peer` subscription's address and
   *  token. Without it, no subscription can name a peer. */
  peers?: PeersCapability;
  /** This box's own catalog as served, and the key that seals it: a `here`
   *  subscription's. Without it, none can be made. */
  here?(): Promise<{ bytes: Buffer; key: string } | undefined>;
}

type SyncedBy = Pick<PublishedBy, "job" | "runId">;

export interface Subscriptions {
  /** Every subscription, reported on what is installed (`installed`: the
   *  fold a caller read already, so it is not read twice). */
  list(installed?: InstalledPackage[]): Promise<SubscriptionInfo[]>;
  get(id: string): Promise<SubscriptionInfo | undefined>;
  /** Write (or replace) a subscription; the next sync uses it. */
  set(sub: Subscription): Promise<SubscriptionInfo>;
  /** Stop following, a bundle's parts with it; with `uninstall`, every
   *  package it brought goes through the distro's door (forks kept). */
  delete(id: string, opts?: { uninstall?: boolean }): Promise<{ removed: boolean; uninstalled: string[] }>;
  /** `by`: the run and the job this one read is for, `package/follow`'s,
   *  recorded on what it installs. A later read is nobody's. */
  sync(id: string, by?: SyncedBy): Promise<SyncOutcome>;
  /** `pkg` was uninstalled: where it came from says nothing of the next one
   *  of that name. An edit that was kept leaves it here, and its note. */
  forget(pkg: string): Promise<void>;
  /** Note a release this strut pushed to what `id` follows (`pushed`), and
   *  that its person saw what was set aside (`setAside` cleared). */
  markPushed(id: string, digest: string): Promise<void>;
  /** Lock an item of a team's package here, or unlock it (`locked`). */
  lock(id: string, item: string, locked: boolean): Promise<void>;
  /** This box's own subscription to `pkg` (`here`), if it has one: its id.
   *  Reads the records alone. */
  hereOf(pkg: string): Promise<string | undefined>;
  /** The team's subscription that installed `pkg` here, with its state: a
   *  peer's (`peer`), or this box's own (`here`). */
  team(pkg: string): Promise<(SubscriptionState & { id: string; peer?: string; here?: true }) | undefined>;
  /** A follower on Released moves to Latest (package-homes Decided 24):
   *  the subscription that follows `pkg` alone from a peer on another
   *  channel is set to the peer's latest (`main`) and read. Its id when it
   *  moved; undefined when nothing follows `pkg` that way. Reads the records
   *  alone until then. */
  toLatest(pkg: string): Promise<{ id: string; sync: SyncOutcome } | undefined>;
  /** Every subscription — to one publisher key, when named; `git: false`
   *  leaves the `git+` ones out (a publisher's ping: they have none). */
  syncAll(filter?: { key?: string; git?: boolean }): Promise<SyncOutcome[]>;
}

/** Why a subscription is not one, or nothing. */
export function subscriptionProblem(sub: Partial<Subscription>): string | undefined {
  const idProblem = peerIdProblem(sub.id);
  if (idProblem) return `id ${idProblem}`;
  if (sub.id === "sync") return 'id "sync" is the sync route\'s';
  if ((sub as Record<string, unknown>)["tokenSecret"] !== undefined) return TOKEN_SECRET_GONE;
  if (sub.ref !== undefined) {
    if (sub.key !== undefined || sub.url !== undefined || sub.channel !== undefined || sub.token !== undefined || sub.peer !== undefined || sub.package !== undefined || sub.here !== undefined) {
      return "a subscription is { key, url, channel?, package?, token? } (a catalog), { peer, channel?, package?, key? } (a catalog through a peer), { here: true, package } (this box's own) or { ref } (a git branch), not both";
    }
    return branchRefProblem(sub.ref);
  }
  if (sub.here !== undefined) {
    if (sub.here !== true || sub.key !== undefined || sub.url !== undefined || sub.token !== undefined || sub.peer !== undefined) {
      return "a subscription to this box's own catalog is { here: true, package }: it takes no key, url, peer or token";
    }
    if (typeof sub.package !== "string" || !PACKAGE_NAME.test(sub.package)) return "package is the package of this box's catalog it runs (publisher/name)";
    if (sub.channel !== undefined && sub.channel !== "main") return "a subscription to this box's own catalog follows its latest (main), no other channel";
    return undefined;
  }
  const keyProblem = () => {
    try {
      z32Decode(String(sub.key ?? ""));
      return undefined;
    } catch {
      return "key is the publisher's key in z-base-32 (its GET /publisher)";
    }
  };
  if (sub.peer !== undefined) {
    if (sub.url !== undefined || sub.token !== undefined) {
      return "a subscription through a peer is { peer, channel?, package?, key? }: the peer's record says where it is and which token reads it, so it takes no url or token";
    }
    const peerProblem = peerIdProblem(sub.peer);
    if (peerProblem) return `peer ${peerProblem}`;
    // Read off the peer at the PUT when left out.
    if (sub.key !== undefined && keyProblem()) return keyProblem();
  } else {
    if (keyProblem()) return keyProblem();
    try {
      normalizeBaseUrl(sub.url);
    } catch {
      return "url is the http(s) base URL of the strut that serves the catalog";
    }
  }
  if (sub.package !== undefined && (typeof sub.package !== "string" || !PACKAGE_NAME.test(sub.package))) return "package is one package of the catalog (publisher/name)";
  if (sub.channel !== undefined && (typeof sub.channel !== "string" || !CHANNEL_NAME.test(sub.channel))) return "channel is a channel's name ([a-z0-9][a-z0-9._-]*)";
  if (sub.token !== undefined && (typeof sub.token !== "string" || !sub.token)) return "token is the read token the publisher minted";
  return undefined;
}

export function createSubscriptions(deps: SubscriptionsDeps): Subscriptions {
  const doFetch = deps.fetch ?? fetch;
  /** The secret that serves a `git+` ref's host, if one does. */
  const secretOfRef = (ref: string): string | undefined => {
    const parsed = parseGitRef(ref);
    return typeof parsed === "string" ? undefined : (deps.gitSecret ?? strutGitSecret)(parsed.repo.url);
  };
  const fileOf = (id: string, ext: string) => join(deps.dir, `${Buffer.from(id, "utf8").toString("hex")}.${ext}`);

  const read = async (id: string): Promise<Subscription | undefined> => {
    const raw = await deps.secrets.get(keyFor(id));
    return raw ? ({ id, ...(JSON.parse(raw) as Omit<Subscription, "id">) } as Subscription) : undefined;
  };
  const readState = async (id: string): Promise<SubscriptionState> => {
    try {
      return JSON.parse(await readFile(fileOf(id, "json"), "utf8")) as SubscriptionState;
    } catch (err: any) {
      if (err?.code === "ENOENT") return {};
      throw err;
    }
  };
  const write = async (path: string, data: string | Buffer) => {
    await mkdir(deps.dir, { recursive: true });
    const tmp = `${path}.${randomBytes(6).toString("hex")}`;
    await writeFile(tmp, data);
    await rename(tmp, path);
  };
  const writeState = (id: string, state: SubscriptionState) => write(fileOf(id, "json"), JSON.stringify(state, null, 2));

  /** A bundle's part as a subscription of its own: the bundle's person. */
  const partOf = (bundle: Subscription, ref: string): Subscription & { ref: string } => ({ id: partIdOf(bundle.id, ref), ref, ...(bundle.actor ? { actor: bundle.actor } : {}) });

  const info = async (sub: Subscription, installed?: InstalledPackage[]): Promise<SubscriptionInfo> => {
    const { token, ...rest } = sub;
    const all = installed ?? (await deps.installed());
    const { takes: _takes, ...state } = await readState(sub.id);
    const base = {
      ...rest,
      // A branch shows the secret it is read with; a catalog at a url,
      // whether it has a token; one through a peer, nothing (the peer's).
      ...(sub.ref ? (secretOfRef(sub.ref) ? { tokenSecret: secretOfRef(sub.ref) } : {}) : sub.peer || sub.here ? {} : { token: !!token }),
      ...state,
    };
    const refs = state.applied?.bundle?.refs;
    if (!refs) {
      const mine = all.filter((p) => holderOf(p) === sub.id);
      return {
        ...base,
        packages: mine.map((p) => ({
          package: p.package,
          ...(p.version ? { version: p.version } : {}),
          ...(p.digest ? { digest: p.digest } : {}),
          diverged: p.items.filter((i) => i.modified).map((i) => i.name),
        })),
      };
    }
    // A bundle: each part as its own subscription reports, and its parts' packages, waits and holds together.
    const parts = await Promise.all(refs.map((ref) => info(partOf(sub, ref), all)));
    const secrets = [...new Set(parts.flatMap((p) => p.waiting?.secrets ?? []))].sort();
    return { ...base, packages: parts.flatMap((p) => p.packages), ...leftOut({ secrets }, parts.flatMap((p) => p.held ?? [])), parts };
  };
  const ids = async () =>
    (await deps.secrets.list())
      .map((s) => s.name)
      .filter((n) => n.startsWith(PREFIX))
      .map(idOf)
      .sort();

  /** The peers as a subscription's person reaches them: their own token for
   *  a peer, else the box's (plans/peer-person-links.md); nobody's, the box's. */
  const peersOf = (actor: string | undefined): PeersCapability => {
    if (!deps.peers) throw new Error("subscription_invalid: this strut server reaches no peers, so a subscription cannot name one");
    return actor && deps.peers.forPrincipal ? deps.peers.forPrincipal(actor) : deps.peers;
  };
  /** A request to a `peer` subscription's peer: `path` under its base URL,
   *  the token put on inside. A peer it does not reach is `peer_unknown:`. */
  const viaPeer = async (sub: Subscription, path: string, init: { headers?: Record<string, string>; signal?: AbortSignal } = {}): Promise<Response> => {
    const peers = peersOf(sub.actor);
    try {
      return await peers.fetch(sub.peer!, path, init);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith("peer_unknown:")) throw err;
      throw new Error(`subscription_unreachable: the peer ${sub.peer}: ${message}`);
    }
  };
  /** What a refusal names: the peer, this box, or the url. */
  const whereOf = (sub: Subscription) => (sub.peer ? `the peer ${sub.peer}` : sub.here ? "this strut server's own catalog" : normalizeBaseUrl(sub.url!));

  /** A `peer` subscription's key, read off the peer's `GET /publisher` at
   *  the `PUT`; a key the `PUT` names must be the peer's. */
  const peerKey = async (sub: Subscription): Promise<string> => {
    const res = await viaPeer(sub, "/publisher", { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`subscription_refused: the peer ${sub.peer} answered ${res.status} for its publisher${text ? `: ${text.slice(0, 200)}` : ""}`);
    }
    const key = ((await res.json().catch(() => null)) as { key?: unknown } | null)?.key;
    try {
      z32Decode(typeof key === "string" ? key : "");
    } catch {
      throw new Error(`subscription_refused: the peer ${sub.peer} named no publisher key`);
    }
    if (sub.key !== undefined && sub.key !== key) throw new Error(`subscription_invalid: the peer ${sub.peer}'s publisher key is ${key as string}, not ${sub.key}`);
    return key as string;
  };

  /** The catalog: fetched, or the one accepted when it has not changed. */
  const catalogOf = async (sub: Subscription, state: SubscriptionState): Promise<{ card: Catalog; digest: string; bytes: Buffer }> => {
    const where = whereOf(sub);
    const last = state.accepted ? { seq: state.accepted.seq, digest: state.accepted.digest } : undefined;
    if (sub.here) {
      // This box's own: read where it is kept, checked as any catalog is.
      const own = await deps.here?.();
      if (!own) throw new Error(`subscription_refused: ${where} holds nothing yet`);
      const { card, digest } = readCard(own.bytes, { key: own.key, ...(last ? { last } : {}) });
      return { card, digest, bytes: own.bytes };
    }
    const kept = state.accepted ? await readFile(fileOf(sub.id, "catalog.json")).catch(() => undefined) : undefined;
    const headers: Record<string, string> = kept ? { "if-none-match": `"${state.accepted!.digest}"` } : {};
    const init = { headers, signal: AbortSignal.timeout(30_000) };
    let res: Response;
    if (sub.peer) res = await viaPeer(sub, "/packages/catalog", init);
    else {
      try {
        res = await doFetch(`${where}/packages/catalog${sub.token ? `?t=${encodeURIComponent(sub.token)}` : ""}`, init);
      } catch (err) {
        throw new Error(`subscription_unreachable: ${where}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    let bytes: Buffer;
    if (res.status === 304 && kept) bytes = kept;
    else if (res.ok) bytes = Buffer.from(await res.arrayBuffer());
    else {
      const text = await res.text().catch(() => "");
      throw new Error(`subscription_refused: ${where} answered ${res.status} for its catalog${text ? `: ${text.slice(0, 200)}` : ""}`);
    }
    const { card, digest } = readCard(bytes, { key: sub.key!, ...(last ? { last } : {}) });
    return { card, digest, bytes };
  };

  /** The releases to apply, requirements first, and every archive they need. */
  const targetsOf = (sub: Subscription, card: Catalog): Array<{ package: string; release: CatalogRelease }> => {
    const held = sub.channel !== undefined ? Object.keys(card.channels?.[sub.channel] ?? {}) : Object.keys(card.packages);
    // One package: what it requires comes with it, from the same catalog (fetchAll).
    const names = sub.package !== undefined ? held.filter((p) => p === sub.package) : held;
    const wanted = new Map<string, CatalogRelease>();
    for (const pkg of names.sort()) {
      const release = releaseFor(card, pkg, sub.channel);
      if (release) wanted.set(pkg, release);
    }
    // Requirements first: a package after the ones of the set it requires.
    const out: Array<{ package: string; release: CatalogRelease }> = [];
    const placed = new Set<string>();
    const place = (pkg: string, path: string[] = []) => {
      if (placed.has(pkg) || path.includes(pkg)) return;
      const release = wanted.get(pkg)!;
      for (const r of release.requires?.packages ?? []) if (wanted.has(r.package)) place(r.package, [...path, pkg]);
      placed.add(pkg);
      out.push({ package: pkg, release });
    };
    for (const pkg of wanted.keys()) place(pkg);
    return out;
  };

  const fetchAll = async (sub: Subscription, card: Catalog, targets: Array<{ package: string; release: CatalogRelease }>) => {
    if (sub.here) {
      // What this box published or took is in its cache already.
      for (const t of targets) {
        if (!(await deps.cache.get(t.release.digest))) throw new Error(`subscription_refused: ${t.package} at ${t.release.digest} is in this strut server's catalog and no longer in its cache`);
      }
      return;
    }
    let base: string;
    let fetchVia: typeof fetch = doFetch;
    if (sub.peer) {
      // The peer's own archive route goes through the peer, with the token;
      // a release's other urls (a mirror) are fetched as they are, with none.
      const peers = peersOf(sub.actor);
      const at = (await peers.list()).find((p) => p.id === sub.peer);
      if (!at) throw new Error(`peer_unknown: no peer "${sub.peer}" for this subscription's person`);
      base = normalizeBaseUrl(at.baseUrl);
      fetchVia = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.startsWith(`${base}/`)) return doFetch(input, init);
        return peers.fetch(sub.peer!, url.slice(base.length), {
          ...(init?.headers ? { headers: init.headers as Record<string, string> } : {}),
          ...(init?.signal ? { signal: init.signal } : {}),
        });
      }) as typeof fetch;
    } else base = normalizeBaseUrl(sub.url!);
    const self = (pkg: string, digest: string) => `${archiveUrl(base, pkg, digest)}${!sub.peer && sub.token ? `&t=${encodeURIComponent(sub.token)}` : ""}`;
    const queue = targets.map((t) => ({ package: t.package, digest: t.release.digest, urls: t.release.urls ?? [], tar: t.release.tar }));
    const done = new Set<string>();
    while (queue.length) {
      const next = queue.shift()!;
      if (done.has(next.digest)) continue;
      done.add(next.digest);
      const got = await fetchArchive({ urls: [self(next.package, next.digest), ...next.urls], digest: next.digest, cache: deps.cache, package: next.package, fetch: fetchVia, ...(next.tar ? { tarSha256: next.tar.sha256 } : {}) });
      // What it requires and the catalog lists comes from the same place;
      // anything else resolves from its own source hint at install.
      for (const r of got.manifest.requires?.packages ?? []) {
        const listed = card.packages[r.package]?.releases.find((x) => x.digest === r.digest);
        if (listed) queue.push({ package: r.package, digest: r.digest, urls: listed.urls ?? [], tar: listed.tar });
      }
    }
  };

  /** What this subscription installed that is not going in (the release
   *  dropped it, it waits for a secret, or it is a part the bundle's
   *  release does not list — `parts`, the parts it does) goes out through
   *  the distro's door; what could not, said as warnings. The state of a
   *  part that went is dropped. */
  const dropOthers = async (id: string, release: Array<{ package: string }>, go: Array<{ package: string }>, warnings: string[], by: "channel" | "branch", parts = new Set<string>()) => {
    const holds = new Set(release.map((p) => p.package));
    const keep = new Set(go.map((p) => p.package));
    const stopped = new Set<string>();
    for (const p of await deps.installed()) {
      const holder = holderOf(p);
      const part = !!holder?.startsWith(`${id}/`);
      if (!(holder === id && !keep.has(p.package)) && !(part && !parts.has(holder!))) continue;
      if (part) stopped.add(holder!);
      try {
        await deps.uninstall(p.package, { door: "distro" });
      } catch (err) {
        const why = part ? "which the bundle no longer lists" : holds.has(p.package) ? "which waits for its secrets" : `which the ${by} no longer holds`;
        warnings.push(`${p.package}, ${why}, was not uninstalled: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const part of stopped) await rm(fileOf(part, "json"), { force: true });
  };

  /** Every subscription here, and every part of a bundle among them: who
   *  may hold a package. */
  const holders = async (): Promise<Set<string>> => {
    const out = new Set<string>();
    for (const id of await ids()) {
      out.add(id);
      for (const ref of (await readState(id)).applied?.bundle?.refs ?? []) out.add(partIdOf(id, ref));
    }
    return out;
  };

  /** The secrets gate (§2), over a set ordered requirements first: a
   *  package waits when its `requires.secrets` names one this deployment
   *  has not set, or when it requires a package of the set that waits. And
   *  one package, one subscription: a package another subscription here
   *  holds is left to it, and so is one from somewhere else whose name only
   *  a later release lists (`held`). `go` is what may go in; `waiting`, the
   *  secrets to set. */
  const gate = async <T extends { package: string; digest: string; requires?: PackageManifest["requires"] }>(
    sub: Subscription,
    state: SubscriptionState,
    set: T[],
  ): Promise<{ go: T[]; waiting?: { secrets: string[] }; held?: HeldPackage[] }> => {
    const others = [...(await holders())].filter((h) => h !== sub.id);
    const may = mayTake(sub, state);
    // What this strut pushed there itself is its own.
    const added = new Set(may ? set.filter((t) => !may.has(t.package) && !state.pushed?.includes(t.digest)).map((t) => t.package) : []);
    // With no other subscription and no name added, nothing is read.
    const heldBy = new Map<string, string>();
    if (others.length || added.size) {
      const keep = await elsewhere(sub);
      for (const p of await deps.installed()) {
        const holder = holderOf(p);
        const by = holder && others.includes(holder) ? subscriptionRef(holder) : added.has(p.package) && holder !== sub.id ? keep(p) : undefined;
        if (by) heldBy.set(p.package, by);
      }
    }
    const out = new Set<string>();
    const secrets = new Set<string>();
    const held: HeldPackage[] = [];
    for (const t of set) {
      const by = heldBy.get(t.package);
      if (by) {
        held.push({ package: t.package, by });
        continue;
      }
      for (const name of t.requires?.secrets ?? []) {
        // An empty value is none: compose hands strut an unset setting as "".
        if (hasValue(await deps.secret?.(name, sub.actor).catch(() => undefined))) continue;
        secrets.add(name);
        out.add(t.package);
      }
      if (t.requires?.packages?.some((r) => out.has(r.package))) out.add(t.package);
    }
    return { go: set.filter((t) => !out.has(t.package) && !heldBy.has(t.package)), ...leftOut({ secrets: [...secrets].sort() }, held) };
  };
  /** The names an update may take from somewhere else (`takes`): undefined,
   *  every one, as this is the first read of what a person follows. */
  const mayTake = (sub: Subscription, state: SubscriptionState): Set<string> | undefined => {
    // One followed by its name is what the person asked for, whenever it comes.
    if (sub.package !== undefined || state.takes === "any" || (!state.takes && !state.applied)) return undefined;
    // Applied before `takes` was kept: what is in, and what was left to
    // another subscription. What waited for a secret was not named.
    if (!state.takes && state.waiting) return undefined;
    return new Set(state.takes ?? [...state.applied!.packages, ...(state.held ?? [])].map((p) => p.package));
  };
  /** `takes` once `release` is read, `packages` of it here. */
  const takesAfter = (sub: Subscription, state: SubscriptionState, release: Array<{ package: string }>, packages: Array<{ package: string }>): string[] => {
    const may = mayTake(sub, state);
    return release.map((t) => t.package).filter((name) => !may || may.has(name) || packages.some((p) => p.package === name));
  };
  /** The last sync put in exactly what may go in now, but for what it held
   *  (`holds`), which is or is not here. */
  const sameAs = (applied: SubscriptionState["applied"], go: Array<{ package: string; digest: string }>, holds: HeldPackage[]) => {
    const names = (set: Array<{ package: string; digest: string }>) => set.filter((p) => !holds.some((h) => h.for === p.package)).map((p) => `${p.package} ${p.digest}`).sort().join("\n");
    return !!applied && names(applied.packages) === names(go);
  };

  const readPlaces = async (): Promise<Places> => {
    try {
      return JSON.parse(await readFile(join(deps.dir, PLACES_FILE), "utf8")) as Places;
    } catch (err: any) {
      if (err?.code === "ENOENT") return {};
      throw err;
    }
  };
  /** One at a time, over every subscription: an apply, or a change to `Places`. */
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(f: () => Promise<T>): Promise<T> => {
    const run = turn.then(f);
    turn = run.catch(() => undefined);
    return run;
  };
  const writePlaces = (places: Places) => write(join(deps.dir, PLACES_FILE), JSON.stringify(places, null, 2));
  /** Where a subscription's packages come from: a publisher (its key), this
   *  box's own catalog, or a repository folder (a part's: its bundle's). */
  const placeOf = async (sub: Subscription): Promise<string> => {
    if (sub.here) return "here";
    if (sub.key !== undefined) return sub.key;
    const top = sub.id.includes("/") ? await read(sub.id.split("/")[0]!) : undefined;
    const parsed = parseGitRef(top?.ref ?? sub.ref!);
    return typeof parsed === "string" ? sub.id : refSource(parsed);
  };
  /** Whose a package that is here is, when `sub` may not change it for one
   *  of its own that requires it (the header's "WHAT AN UPDATE MAY CHANGE"). */
  const elsewhere = async (sub: Subscription): Promise<NonNullable<InstallOptions["keep"]>> => {
    const [place, places] = await Promise.all([placeOf(sub), readPlaces()]);
    return (here) => {
      const note = places[here.package];
      // Another door has written it since: the note is not of this one.
      const from = here.door === "install" || here.door === "repo" || (here.source && here.source.ref !== note?.ref) ? undefined : note;
      return from?.place === place ? undefined : (from?.by ?? here.source?.ref ?? "an install");
    };
  };

  /** What the last sync held of `go`, when none of it can go in yet: the
   *  package each needs is still another's, and not at the build it needs.
   *  Undefined when one may. */
  const stillHeld = async (sub: Subscription, state: SubscriptionState, go: Array<{ package: string }>): Promise<HeldPackage[] | undefined> => {
    const holds = (state.held ?? []).filter((h) => h.for !== undefined && go.some((t) => t.package === h.for));
    if (!holds.length) return holds;
    const keep = await elsewhere(sub);
    const here = new Map((await deps.installed()).map((p) => [p.package, p]));
    const still = holds.flatMap((h) => {
      const p = here.get(h.package);
      const by = p && p.digest !== h.digest ? keep(p) : undefined;
      return by ? [{ ...h, by }] : [];
    });
    return still.length === holds.length ? still : undefined;
  };

  /** Install what may go in, less each package that needs another build of
   *  one from elsewhere: that one is left as it is, and said (`held`). With
   *  it, `packages`: what of the release is here, one held at the release it
   *  was at. In turn: where each package came from (`Places`) is read before
   *  the install and written after it, and the gate is asked again, since
   *  another subscription's apply may have brought one of these names. */
  const put = async (
    sub: Subscription,
    state: SubscriptionState,
    go: Array<{ package: string; version: string; digest: string; requires?: PackageManifest["requires"] }>,
    install: (go: Array<{ package: string; digest: string }>, keep: InstallOptions["keep"]) => Promise<InstallResult>,
  ): Promise<{ result?: InstallResult; held: HeldPackage[]; packages: NonNullable<SubscriptionState["applied"]>["packages"] }> => {
    const out = await inTurn(async () => {
      const keep = await elsewhere(sub);
      const held: HeldPackage[] = go.length ? ((await gate(sub, state, go)).held ?? []) : [];
      const left = () => go.filter((t) => !held.some((h) => (h.for ?? h.package) === t.package));
      for (let set = left(); set.length; set = left()) {
        try {
          const result = await install(set, keep);
          const from = { place: await placeOf(sub), by: subscriptionRef(sub.id) };
          const refs = new Map((await deps.installed()).map((p) => [p.package, p.source?.ref]));
          await writePlaces({ ...(await readPlaces()), ...Object.fromEntries(result.packages.map((p) => [p.package, { ...from, ref: refs.get(p.package) }])) });
          return { result, held };
        } catch (err) {
          // Refused before a write. One this set does not name is not ours to leave out.
          if (!(err instanceof PackageKept) || !set.some((t) => t.package === err.asked)) throw err;
          held.push({ package: err.here.package, by: err.by, for: err.asked, digest: err.digest });
        }
      }
      return { held };
    });
    const was = (pkg: string) => state.applied?.packages.find((p) => p.package === pkg) ?? [];
    const here = go.filter((t) => !out.held.some((h) => h.for === undefined && h.package === t.package));
    return { ...out, packages: here.flatMap((t) => (out.held.some((h) => h.for === t.package) ? was(t.package) : { package: t.package, version: t.version, digest: t.digest })) };
  };
  /** A `git+` ref: the branch read as serve mode reads it, its package
   *  installed when its digest moved. */
  const syncGit = async (sub: Subscription & { ref: string }, state: SubscriptionState, at: string, by?: SyncedBy): Promise<SyncOutcome> => {
    const { id, ref, actor } = sub;
    const last = state.applied?.ref === ref ? state.applied : undefined;
    const from = last?.commit;
    let to: string | undefined;
    // The token: a person's subscription reads its branch with their own
    // secret alone, never a deployment's that happens to be set; nobody's,
    // with the deployment's.
    let tokenless = false;
    const own = deps.own;
    const secret = actor
      ? async (name: string) => {
          const v = (await own?.(actor, name).catch(() => undefined)) || undefined;
          tokenless = !v;
          return v;
        }
      : deps.secret
        ? (name: string) => deps.secret!(name)
        : undefined;
    try {
      const info = await resolvePackage(ref, {
        cache: deps.cache,
        branch: true,
        ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
        ...(deps.gitSecret ? { gitSecret: deps.gitSecret } : {}),
        ...(deps.gitLocal ? { gitLocal: true } : {}),
        ...(secret ? { secret } : {}),
        ...(deps.shell ? { shell: deps.shell } : {}),
        // The branch still at the commit applied: nothing read out of git.
        ...(last?.commit ? { known: { commit: last.commit, digest: last.digest } } : {}),
      });
      to = info.commit!;
      if (info.manifest.bundle) {
        // A part is a package: a bundle lists packages, never bundles.
        if (id.includes("/")) throw new Error(`package_is_bundle: ${ref} holds the bundle ${info.manifest.package}, and a bundle lists packages, not bundles — list the packages it lists instead`);
        return await syncBundle(sub, state, at, info, from, by);
      }
      const { error: _error, waiting: _waiting, held: _held, ...kept } = state;
      const release = [{ package: info.manifest.package, version: info.manifest.version, digest: info.digest, requires: info.manifest.requires }];
      const { go, waiting, held } = await gate(sub, state, release);
      const status = (moved: boolean, out: { held?: HeldPackage[] }): SyncOutcome["status"] => (waiting ? "waiting" : out.held ? "held" : moved ? "applied" : "current");
      const holds = last?.digest === info.digest ? await stillHeld(sub, state, go) : undefined;
      // What it has under another name, which stays while this one is held.
      const others = (last?.packages ?? []).filter((p) => p.package !== info.manifest.package);
      if (last && holds && sameAs(last, held || holds.length ? [...others, ...go] : go, holds)) {
        // The package did not move, and neither did the gate: the commit is recorded.
        const out = leftOut(waiting, [...(held ?? []), ...holds]);
        await writeState(id, { ...kept, ...out, takes: takesAfter(sub, state, release, last.packages), applied: { ...last, commit: to }, checkedAt: at });
        return { id, status: status(false, out), ...(from ? { from } : {}), to, ...out };
      }
      const { result, held: stopped, ...here } = await put(sub, state, go, (set, keep) =>
        deps.install(set.map((t) => ({ ref: subscriptionRef(id), digest: t.digest, commit: to! })), { door: "distro", keep, ...by, ...(actor ? { actor } : {}) }),
      );
      const out = leftOut(waiting, [...(held ?? []), ...stopped]);
      const warnings = [...(result?.warnings ?? [])];
      // What it installed under another name goes, and so does every part
      // of a bundle the branch held before — but while its package is held,
      // what the branch had before stays as it is.
      if (!out.held) await dropOthers(id, release, go, warnings, "branch");
      const packages = out.held ? [...others, ...here.packages] : here.packages;
      await writeState(id, {
        ...kept,
        ...out,
        takes: takesAfter(sub, state, release, packages),
        applied: { ref, commit: to, digest: info.digest, at, packages, ...(out.held && last?.bundle ? { bundle: last.bundle } : {}) },
        checkedAt: at,
        warnings,
      });
      return { id, status: status(true, out), ...(from ? { from } : {}), to, ...out, ...(result ? { result } : {}) };
    } catch (err) {
      let error = err instanceof Error ? err.message : String(err);
      if (actor && tokenless && error.startsWith("package_repo_denied:")) {
        const name = secretOfRef(ref);
        // A part is made again with its bundle.
        const top = id.split("/")[0]!;
        error +=
          ` — this subscription is ${actor}'s, and is read with their own ${name} alone (never the deployment's), which they have not set: ` +
          `they set it (PUT /actors/${encodeURIComponent(actor)}/secrets/${name}), or a person who has one makes the subscription again (PUT /packages/subscriptions/${encodeURIComponent(top)}) and it is theirs`;
      }
      await writeState(id, { ...state, checkedAt: at, error }).catch(() => undefined);
      return { id, status: "error", ...(from ? { from } : {}), ...(to ? { to } : {}), error };
    }
  };

  /** A bundle's release: the parts it no longer lists stop (what each
   *  installed goes, forks kept), then every part it lists is synced as a
   *  subscription to its ref alone, one after another — each read on its
   *  own branch whether or not the bundle moved, so a part's release needs
   *  none of the bundle's. Nothing of the bundle itself is installed. */
  const syncBundle = async (sub: Subscription & { ref: string }, state: SubscriptionState, at: string, info: ResolvedPackage, from: string | undefined, by?: SyncedBy): Promise<SyncOutcome> => {
    const { id, ref } = sub;
    const to = info.commit!;
    const refs = info.manifest.bundle!;
    const last = state.applied?.ref === ref ? state.applied : undefined;
    const parts = refs.map((r) => partOf(sub, r));
    const listed = new Set(parts.map((p) => p.id));
    const warnings: string[] = [];
    // Its own name (a release that was a package) and the parts it dropped.
    await dropOthers(id, [], [], warnings, "branch", listed);
    for (const r of state.applied?.bundle?.refs ?? []) {
      const part = partIdOf(id, r);
      if (!listed.has(part)) await rm(fileOf(part, "json"), { force: true });
    }
    const moved = last?.digest !== info.digest;
    const { error: _error, waiting: _waiting, held: _held, ...kept } = state;
    // A part a later release adds is no first follow: it takes nothing that
    // is here from somewhere else.
    if (state.applied) {
      const before = new Set((state.applied.bundle?.refs ?? []).map((r) => partIdOf(id, r)));
      for (const part of parts) if (!before.has(part.id)) await writeState(part.id, { takes: [] });
    }
    // The list first: a part this release adds is a subscription here from
    // now on. `checkedAt` once every part is read: a page that waits for it
    // to move waits for the whole bundle.
    const next: SubscriptionState = {
      ...kept,
      takes: [],
      applied: moved ? { ref, commit: to, digest: info.digest, at, packages: [], bundle: { package: info.manifest.package, version: info.manifest.version, refs } } : { ...last!, commit: to },
      ...(moved || warnings.length ? { warnings } : {}),
    };
    await writeState(id, next);
    const outcomes: SyncOutcome[] = [];
    for (const part of parts) outcomes.push(await syncGit(part, await readState(part.id), at, by));
    await writeState(id, { ...next, checkedAt: at });
    const secrets = [...new Set(outcomes.flatMap((o) => o.waiting?.secrets ?? []))].sort();
    return {
      id,
      status: pressing([moved ? "applied" : "current", ...outcomes.map((o) => o.status)]),
      ...(from ? { from } : {}),
      to,
      ...leftOut({ secrets }, outcomes.flatMap((o) => o.held ?? [])),
      parts: outcomes,
    };
  };

  /** A team's subscription after an apply: what the release set aside is
   *  added, and every mark of an item that is no longer an edit here goes. */
  const marks = async (state: SubscriptionState, result: InstallResult | undefined, at: string): Promise<Pick<SubscriptionState, "setAside" | "locked" | "behind">> => {
    const items = (result?.packages ?? []).flatMap((p) => p.items);
    const keyOf = (i: { kind: string; name: string }) => `${i.kind}:${i.name}`;
    const aside = items.filter((i) => i.setAside).map((i) => ({ kind: i.kind as string, name: i.name, ...(i.setAside!.version ? { version: i.setAside!.version } : {}), at }));
    const kept = items.filter((i) => i.behind).map(keyOf);
    if (!aside.length && !kept.length && !state.setAside?.length && !state.locked?.length && !state.behind?.length) return {};
    // A Concept page whose edit cannot be told counts as one, as an install counts it.
    const edits = new Set((await deps.installed()).flatMap((p) => p.items.filter((i) => i.modified !== false).map(keyOf)));
    const setAside = [...(state.setAside ?? []).filter((a) => !edits.has(keyOf(a)) && !aside.some((b) => keyOf(b) === keyOf(a))), ...aside];
    const locked = (state.locked ?? []).filter((k) => edits.has(k));
    const behind = [...new Set([...(state.behind ?? []), ...kept])].filter((k) => edits.has(k));
    return { setAside: setAside.length ? setAside : undefined, locked: locked.length ? locked : undefined, behind: behind.length ? behind : undefined };
  };
  /** One change to a subscription's state, in line with its syncs, so
   *  neither write loses the other's. */
  const amend = async (id: string, change: (state: SubscriptionState) => SubscriptionState): Promise<void> => {
    const run = (tail.get(id) ?? Promise.resolve()).catch(() => undefined).then(async () => writeState(id, change(await readState(id))));
    tail.set(id, run);
    await run;
  };

  const syncOnce = async (id: string, by?: SyncedBy): Promise<SyncOutcome> => {
    const sub = await read(id);
    if (!sub) return { id, status: "error", error: `subscription_unknown: no subscription "${id}"` };
    const state = await readState(id);
    const at = new Date().toISOString();
    if (sub.ref) return syncGit(sub as Subscription & { ref: string }, state, at, by);
    try {
      const { card, digest, bytes } = await catalogOf(sub, state);
      state.accepted = { seq: card.seq, digest, at };
      await write(fileOf(id, "catalog.json"), bytes);
      const targets = targetsOf(sub, card);
      // The catalog carries each release's `requires`, sealed with it: a
      // package that waits is never fetched.
      const release = targets.map((t) => ({ package: t.package, version: t.release.version, digest: t.release.digest, requires: t.release.requires }));
      const { go, waiting, held } = await gate(sub, state, release);
      const { error: _error, waiting: _waiting, held: _held, ...kept } = state;
      const status = (moved: boolean, out: { held?: HeldPackage[] }): SyncOutcome["status"] => (waiting ? "waiting" : out.held ? "held" : moved ? "applied" : "current");
      const holds = state.applied?.digest === digest && !state.error ? await stillHeld(sub, state, go) : undefined;
      if (holds && sameAs(state.applied, go, holds)) {
        const out = leftOut(waiting, [...(held ?? []), ...holds]);
        await writeState(id, { ...kept, ...out, takes: takesAfter(sub, state, release, state.applied!.packages), checkedAt: at });
        return { id, status: status(false, out), seq: card.seq, ...out };
      }
      const warnings: string[] = [];
      if (sub.package !== undefined && !targets.some((t) => t.package === sub.package)) {
        warnings.push(`${sub.channel !== undefined ? `the channel ${sub.channel}` : "the catalog"} holds no ${sub.package}`);
      }
      // A team's: its rules, the releases of the set this strut pushed, and what is locked.
      const own = (state.pushed ?? []).filter((d) => go.some((t) => t.digest === d));
      const team = followsTeam(sub) ? { own, locked: state.locked ?? [] } : undefined;
      if (go.length) await fetchAll(sub, card, targets.filter((t) => go.some((g) => g.package === t.package)));
      const { result, held: stopped, ...here } = await put(sub, state, go, (set, keep) =>
        deps.install(
          set.map((t) => ({ ref: subscriptionRef(id), digest: t.digest })),
          { door: "distro", keep, ...by, ...(sub.actor ? { actor: sub.actor } : {}), ...(team ? { team } : {}) },
        ),
      );
      const out = leftOut(waiting, [...(held ?? []), ...stopped]);
      warnings.push(...(result?.warnings ?? []));
      // One held is not applied: what was pushed of it stays noted.
      const pushed = (state.pushed ?? []).filter((d) => !here.packages.some((p) => p.digest === d));
      // What it installed that the channel no longer holds, or that waits, goes the same way.
      await dropOthers(id, targets, go, warnings, "channel");
      await writeState(id, {
        ...kept,
        ...out,
        takes: takesAfter(sub, state, release, here.packages),
        applied: { seq: card.seq, digest, at, packages: here.packages },
        checkedAt: at,
        ...(warnings.length ? { warnings } : { warnings: [] }),
        ...(pushed.length ? { pushed } : { pushed: undefined }),
        ...(team ? await marks(state, result, at) : {}),
      });
      return { id, status: status(true, out), seq: card.seq, ...out, ...(result ? { result } : {}) };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      await writeState(id, { ...state, checkedAt: at, error }).catch(() => undefined);
      return { id, status: "error", error };
    }
  };

  // One run per subscription at a time; a ping while one runs waits for
  // one more run after it, which every later ping joins until it starts.
  const queued = new Map<string, Promise<SyncOutcome>>();
  const tail = new Map<string, Promise<unknown>>();
  const sync = (id: string, by?: SyncedBy): Promise<SyncOutcome> => {
    const waiting = queued.get(id);
    if (waiting) return waiting;
    const run = (tail.get(id) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => {
        queued.delete(id);
        return syncOnce(id, by);
      });
    queued.set(id, run);
    tail.set(id, run);
    return run;
  };

  return {
    async list(given) {
      const installed = given ?? (await deps.installed());
      const out: SubscriptionInfo[] = [];
      for (const id of await ids()) {
        const sub = await read(id);
        if (sub) out.push(await info(sub, installed));
      }
      return out;
    },
    async get(id) {
      const sub = await read(id);
      return sub ? info(sub) : undefined;
    },
    async set(sub) {
      const problem = subscriptionProblem(sub);
      if (problem) throw new Error(`subscription_invalid: ${problem}`);
      if (sub.here && !deps.here) throw new Error("subscription_invalid: this strut server keeps no catalog of its own to follow");
      const { id, ...rest }: Subscription =
        sub.ref !== undefined
          ? { id: sub.id, ref: sub.ref, ...(sub.actor ? { actor: sub.actor } : {}) }
          : sub.here
            ? { id: sub.id, here: true, package: sub.package!, channel: "main", ...(sub.actor ? { actor: sub.actor } : {}) }
          : sub.peer !== undefined
            ? {
                id: sub.id,
                peer: sub.peer,
                // Read off the peer now, and kept: every catalog after is held to it.
                key: await peerKey(sub),
                ...(sub.channel !== undefined ? { channel: sub.channel } : {}),
                ...(sub.package !== undefined ? { package: sub.package } : {}),
                ...(sub.actor ? { actor: sub.actor } : {}),
              }
            : { ...sub, url: normalizeBaseUrl(sub.url!) };
      const before = await read(id);
      await deps.secrets.set(keyFor(id), JSON.stringify(rest));
      // Another publisher or ref under the same name starts over: its seq
      // (or its commit) is its own.
      if (before && (before.key !== rest.key || before.ref !== rest.ref || before.here !== rest.here)) {
        // Once a sync under way has ended, or it would write the old one back.
        let refs: string[] = [];
        await amend(id, (state) => {
          refs = state.applied?.bundle?.refs ?? [];
          return {};
        });
        for (const x of [fileOf(id, "catalog.json"), ...refs.map((r) => fileOf(partIdOf(id, r), "json"))]) await rm(x, { force: true });
        // What it brought moves with it: a person pointed it there.
        const place = await placeOf({ id, ...rest });
        const mine = (by: string) => by === subscriptionRef(id) || by.startsWith(`${subscriptionRef(id)}/`);
        await inTurn(async () => writePlaces(Object.fromEntries(Object.entries(await readPlaces()).map(([pkg, from]) => [pkg, mine(from.by) ? { ...from, place } : from]))));
      } else if (before && (before.channel !== rest.channel || before.package !== rest.package)) {
        await amend(id, (state) => (state.applied ? { ...state, takes: "any" } : state));
      }
      return info({ id, ...rest });
    },
    async delete(id, opts = {}) {
      const sub = await read(id);
      if (!sub) return { removed: false, uninstalled: [] };
      // A sync under way ends first: nothing of it goes in after the stop.
      await tail.get(id)?.catch(() => undefined);
      const parts = ((await readState(id)).applied?.bundle?.refs ?? []).map((r) => partIdOf(id, r));
      const uninstalled: string[] = [];
      if (opts.uninstall) {
        // Everything it brought: under its own name, and under each part's.
        for (const p of await deps.installed()) {
          const holder = holderOf(p);
          if (holder !== id && !holder?.startsWith(`${id}/`)) continue;
          await deps.uninstall(p.package, { door: "distro" });
          uninstalled.push(p.package);
        }
      }
      await deps.secrets.delete(keyFor(id));
      for (const x of [id, ...parts]) await rm(fileOf(x, "json"), { force: true });
      await rm(fileOf(id, "catalog.json"), { force: true });
      return { removed: true, uninstalled };
    },
    sync,
    forget: (pkg) =>
      inTurn(async () => {
        const { [pkg]: was, ...rest } = await readPlaces();
        if (was && !(await deps.installed()).some((p) => p.package === pkg)) await writePlaces(rest);
      }),
    markPushed: (id, digest) => amend(id, ({ setAside: _seen, ...state }) => ({ ...state, pushed: [...(state.pushed ?? []).filter((d) => d !== digest), digest].slice(-10) })),
    lock: (id, item, locked) =>
      amend(id, (state) => {
        const rest = (state.locked ?? []).filter((k) => k !== item);
        const next = locked ? [...rest, item] : rest;
        const { locked: _was, ...kept } = state;
        return { ...kept, ...(next.length ? { locked: next } : {}) };
      }),
    async hereOf(pkg) {
      for (const id of await ids()) {
        const sub = await read(id);
        if (sub?.here && sub.package === pkg) return id;
      }
      return undefined;
    },
    async team(pkg) {
      for (const id of await ids()) {
        const sub = await read(id);
        if (!sub || !followsTeam(sub)) continue;
        const state = await readState(id);
        if (state.applied?.packages.some((p) => p.package === pkg)) return { ...state, id, ...(sub.peer ? { peer: sub.peer } : { here: true as const }) };
      }
      return undefined;
    },
    async toLatest(pkg) {
      for (const id of await ids()) {
        const sub = await read(id);
        if (!sub?.peer || sub.package !== pkg || sub.channel === "main") continue;
        // The same peer and key: its state stands, but the catalog it applied
        // is forgotten, so the next read takes the latest's release even
        // when the catalog has not moved (`sameAs` compares the set alone).
        const { id: _id, ...rest } = sub;
        await deps.secrets.set(keyFor(id), JSON.stringify({ ...rest, channel: "main" }));
        await amend(id, (s) => (s.applied ? { ...s, applied: { ...s.applied, digest: "" } } : s));
        return { id, sync: await sync(id) };
      }
      return undefined;
    },
    async syncAll(filter = {}) {
      const all = await ids();
      const subs = (await Promise.all(all.map(read))).filter((s): s is Subscription => !!s && (!filter.key || s.key === filter.key) && (filter.git !== false || !s.ref));
      return Promise.all(subs.map((s) => sync(s.id)));
    },
  };
}
