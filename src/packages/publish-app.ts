/**
 * PUBLISH AN APP TO A LINKED SERVER, in one act: an app made here
 * (`my-game`) becomes the team's (`acme/my-game/my-game`), there and here,
 * and a later change to it goes up the same way.
 *
 * Nothing here is a second way to send a package. The app is built as a
 * package holding it and what it grants (./build.ts), sent by `PushSender`
 * (./pushes.ts), run there because the send asks for it (`run`), and
 * followed here by the subscription a push makes. What this adds is the one
 * thing a push alone does not do: YOUR COPY BECOMES THE TEAM'S COPY. Once the
 * server took the app, the one here moves to the team's name with all it has
 * (`apps.move`), and so do the workflows and steps it brought that nothing
 * else here uses. The sync after it finds them as the release has them and
 * stamps them in place (`InstallOptions.team`), so there is one app here, not
 * the old one beside a downloaded one. A server that refuses changes nothing
 * here.
 *
 * Its name there is the server's own publisher name and the app's, numbered
 * when the server has another of that name: nobody types one.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AppsCapability } from "../apps/apps.js";
import { globToRegExp } from "../closure.js";
import { packagePrefixOf } from "../package-lookup.js";
import type { PeersCapability } from "../peers.js";
import type { Automations } from "../scheduler.js";
import type { RunStore } from "../store.js";
import { publishedBy, versionLabelOrder, workflowProvenance, type WorkspaceStore } from "../workspace.js";
import { stampStepType, stampWorkflowName, type BuildResult } from "./build.js";
import type { CachedPackage, PackageCache } from "./cache.js";
import type { InstalledPackage } from "./installed.js";
import { PushRefusal, type PackageChange, type PushRecord, type PushSender, type SendOutcome } from "./pushes.js";
import type { Subscriptions } from "./subscriptions.js";

export interface AppPublisherDeps {
  workspace: WorkspaceStore;
  apps: AppsCapability;
  sender: PushSender;
  subscriptions: Pick<Subscriptions, "list" | "team">;
  installed(): Promise<InstalledPackage[]>;
  cache: Pick<PackageCache, "get">;
  /** Is what a release holds here as the release has it (`isAsReleased`)? */
  asReleased(release: CachedPackage): Promise<boolean>;
  /** The peers as a person reaches them (their own link, else the server's). */
  peers(actor?: string): PeersCapability;
  automations: Pick<Automations, "move">;
  runs: Pick<RunStore, "moveRuns">;
  /** Is the app at work here: a run of it going on or waiting, or a job of
   *  its own that has to stay where it is? It keeps its name until then. */
  busy(app: string): Promise<boolean>;
  /** Is a workflow in use here under its own name, by a run in flight, a key
   *  or the public view? It stays. */
  held(workflow: string): Promise<boolean>;
  /** The registry again, once steps moved. */
  refresh(): Promise<unknown>;
  /** The app has another name here now. */
  moved?(from: string, to: string): Promise<void>;
}

/** What publishing an app to a server would do. */
export interface AppPublishPlan {
  app: string;
  title: string;
  to: { id: string; label: string };
  /** `new`: not there yet; `changed`: there, and changed here since;
   *  `same`: there, as it is here; `waiting`: sent, for an admin's yes. */
  state: "new" | "changed" | "same" | "waiting";
  /** `live`: everyone there has it at once; `review`: once an admin there says yes. */
  lands: "live" | "review";
  /** With `new`: the server has an app of this title already, so this adds another. */
  another?: true;
  /** With `changed`: what changed here. */
  changes?: PackageChange[];
  /** With `new`: the app keeps its data in one place for everyone
   *  (`data: { shared: true }`), so once published it starts empty there. */
  startsEmpty?: true;
  /** Why it cannot be published now: the refusal `publish` would give. */
  refused?: { code: string; message: string };
}

export interface AppPublished extends SendOutcome {
  /** The app's name now, here and there. */
  app: string;
  title: string;
}

export interface AppPublisher {
  plan(app: string, to: string, actor?: string): Promise<AppPublishPlan>;
  publish(app: string, to: string, opts?: { message?: string; actor?: string }): Promise<AppPublished>;
}

/** An app's or a server's name as a package segment: `My Game!` → `my-game`. */
const slug = (name: string, fallback: string) => {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 60);
  return s || fallback;
};

const ASK_MS = 15_000;

export function createAppPublisher(deps: AppPublisherDeps): AppPublisher {
  const { workspace } = deps;

  /** The server, what it calls itself, and what it does with this person's app. */
  const serverOf = async (to: string, actor?: string) => {
    const peers = deps.peers(actor);
    const label = (await peers.list()).find((p) => p.id === to)?.label ?? to;
    const get = async (path: string) => {
      try {
        return await peers.fetch(to, path, { signal: AbortSignal.timeout(ASK_MS) });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.startsWith("peer_unknown:")) throw err;
        throw new PushRefusal("release_unreachable", `Can't reach ${label}`, undefined, 502);
      }
    };
    const json = async <T>(path: string) => {
      const r = await get(path);
      return r.ok ? ((await r.json().catch(() => undefined)) as T | undefined) : undefined;
    };
    const info = (await (await get("/publisher")).json().catch(() => ({}))) as { name?: string; membersPush?: string; you?: string };
    const mode = info.membersPush ?? "off";
    const refused =
      info.you === undefined
        ? { code: "app_server_old", message: `${label} needs an update before it can take apps` }
        : info.you !== "admin" && mode === "off"
          ? { code: "release_push_off", message: `${label} takes no apps from its members: ask an admin there to turn on "Others can send changes"` }
          : undefined;
    return { label, json, publisher: slug(info.name ?? to, "team"), lands: info.you !== "admin" && mode === "review" ? ("review" as const) : ("live" as const), ...(refused ? { refused } : {}) };
  };

  /** The app here, and the package it is in when it is a team's. */
  const appOf = async (named: string, to: string) => {
    const name = deps.apps.nameOf(named);
    const rec = await workspace.getApp(name);
    if (!rec) throw new PushRefusal("app_unknown", `there is no app ${named} here`, undefined, 404);
    if (rec.versions[rec.active]?.source === "seed") throw new PushRefusal("app_elsewhere", `${rec.manifest.title} comes with strut: every server has its own`, undefined, 409);
    const pkg = packagePrefixOf(name);
    const installed = pkg ? (await deps.installed()).find((p) => p.package === pkg) : undefined;
    // One sent and waiting for an admin's yes is followed, and not installed yet.
    const home = pkg ? (installed ? (await deps.subscriptions.team(pkg))?.peer : (await deps.subscriptions.list()).find((s) => s.package === pkg && s.peer)?.peer) : undefined;
    if (home && home !== to) throw new PushRefusal("app_elsewhere", `${rec.manifest.title} comes from ${home}: its changes go there`, undefined, 409);
    if (installed && !home) throw new PushRefusal("app_elsewhere", `${rec.manifest.title} was not made here: a change to it stays here`, undefined, 409);
    return { name, title: rec.manifest.title, shared: rec.manifest.data?.shared === true, ...(home ? { package: pkg! } : {}), ...(installed ? { installed } : {}) };
  };

  /** Where the app as it is here stands there, once this person sent it: it
   *  waits for an admin's yes, or it is in and not taken here yet. Only one
   *  built on the release here counts: one waiting on an older release can't
   *  get a yes any more. */
  const sentAs = async (app: Awaited<ReturnType<typeof appOf>>, server: Awaited<ReturnType<typeof serverOf>>) => {
    for (const r of (await server.json<{ releases?: PushRecord[] }>("/packages/releases"))?.releases ?? []) {
      if (r.package !== app.package || r.state === "declined" || r.base !== app.installed?.digest) continue;
      const release = await deps.cache.get(r.digest);
      if (release && (await deps.asReleased(release))) return r.state === "waiting" ? "waiting" : "same";
    }
    return undefined;
  };

  /** Why an app does not get its new name now: what it is doing would write
   *  its files and data under the old one. */
  const atWork = async (app: { name: string; title: string }) =>
    (await deps.busy(app.name)) ? { code: "app_busy", message: `${app.title} is still working on something: publish it once that is done` } : undefined;

  const titleKey = (t: string) => t.trim().toLowerCase();

  const plan: AppPublisher["plan"] = async (named, to, actor) => {
    const app = await appOf(named, to);
    const server = await serverOf(to, actor);
    const base = { app: app.name, title: app.title, to: { id: to, label: server.label }, lands: server.lands, ...(server.refused ? { refused: server.refused } : {}) };
    if (app.package) {
      const changes = (await deps.sender.changes(app.package)).items.filter((i) => i.change !== "set-aside");
      const state = changes.length ? await sentAs(app, server) : "same";
      return state ? { ...base, state } : { ...base, state: "changed", changes };
    }
    const refused = server.refused ?? (await atWork(app));
    const there = refused ? undefined : await server.json<{ apps?: Array<{ title?: string }> }>("/apps");
    return {
      ...base,
      state: "new",
      ...(refused ? { refused } : {}),
      ...(there?.apps?.some((a) => a.title && titleKey(a.title) === titleKey(app.title)) ? { another: true as const } : {}),
      ...(app.shared ? { startsEmpty: true as const } : {}),
    };
  };

  /** A package name nothing has, there or here. */
  const freeName = async (publisher: string, app: string, server: Awaited<ReturnType<typeof serverOf>>) => {
    const card = await server.json<{ packages?: Record<string, unknown> }>("/packages/catalog");
    const here = new Set<string>();
    for (const n of [...(await workspace.listApps()).map((a) => a.name), ...(await workspace.listWorkflows()).map((w) => w.name)]) {
      const pkg = packagePrefixOf(n);
      if (pkg) here.add(pkg);
    }
    for (const s of await deps.subscriptions.list()) if (s.package) here.add(s.package);
    const wanted = `${publisher}/${slug(app.split("/").pop()!, "app")}`;
    for (let n = 1; ; n++) {
      const name = n === 1 ? wanted : `${wanted}-${n}`;
      if (!card?.packages?.[name] && !here.has(name)) return name;
    }
  };

  return {
    plan,
    async publish(named, to, opts = {}) {
      const app = await appOf(named, to);
      const server = await serverOf(to, opts.actor);
      const refused = server.refused ?? (app.package ? undefined : await atWork(app));
      if (refused) throw new PushRefusal(refused.code, refused.message, undefined, 409);
      const send = { peer: to, run: true, ...(opts.message ? { message: opts.message } : {}), ...(opts.actor ? { actor: opts.actor } : {}) };
      // The team's app: what changed here, onto their latest.
      if (app.package) return { ...(await deps.sender.send({ ...send, package: app.package })), app: app.name, title: app.title };
      const pkg = await freeName(server.publisher, app.name, server);
      const name = `${pkg}/${app.name}`;
      const out = await deps.sender.send({
        ...send,
        package: pkg,
        picks: { apps: [app.name], description: app.title },
        sent: async (built) => {
          await deps.apps.move(app.name, name);
          await deps.moved?.(app.name, name);
          await moveUsed(deps, pkg, app.name, built);
        },
      });
      return { ...out, app: name, title: app.title };
    },
  };
}

/** The workflows and steps an app brought along, moved to the team's name
 *  with it: their versions, and a workflow's schedules and past runs, so the
 *  one here under its old name is not left to be changed by mistake. One
 *  something else here uses stays as it was: the release's copy is the app's
 *  own, and is installed beside it. */
async function moveUsed(deps: AppPublisherDeps, pkg: string, app: string, built: BuildResult): Promise<void> {
  const { workspace } = deps;
  const release = await deps.cache.get(built.digest);
  if (!release) return;
  type Brought = { kind: "workflow" | "step"; name: string; to: string; path: string };
  let brought: Brought[] = [];
  for (const i of release.items) {
    if ((i.kind !== "workflow" && i.kind !== "step") || !i.name.startsWith(`${pkg}/`)) continue;
    const name = i.name.slice(pkg.length + 1);
    const here = i.kind === "workflow" ? await workspace.getWorkflowMetadata(name) : await workspace.getStepMetadata(name);
    if (here && !(i.kind === "workflow" && (await deps.held(name)))) brought.push({ kind: i.kind, name, to: i.name, path: join(release.dir, i.path) });
  }
  // What else is here, by name: one it names stays, and then what that one names.
  const others = new Map<string, string>();
  for (const w of await workspace.listWorkflows()) others.set(`workflow:${w.name}`, await workspace.getWorkflowSource(w.name, w.activeVersion).catch(() => ""));
  for (const type of Object.keys(await workspace.getActiveStepHashes())) others.set(`step:${type}`, (await workspace.getStepSource(type))?.code ?? "");
  for (const a of await workspace.listApps()) {
    if (a.name !== `${pkg}/${app}`) others.set(`app:${a.name}`, JSON.stringify((await workspace.getApp(a.name))?.manifest.grants ?? {}));
  }
  for (const b of brought) others.delete(`${b.kind}:${b.name}`);
  for (let settled = false; !settled; ) {
    const stay = brought.filter((b) => [...others].some(([key, text]) => names(text, b) || besides(key, b)));
    settled = !stay.length;
    for (const b of stay) others.set(`${b.kind}:${b.name}`, await readFile(b.path, "utf-8"));
    brought = brought.filter((b) => !stay.includes(b));
  }
  for (const b of brought) {
    const sent = await readFile(b.path, "utf-8");
    if (b.kind === "workflow") await moveWorkflow(deps, b.name, b.to, sent);
    else await moveStep(deps, b.name, b.to, sent);
  }
  if (brought.some((b) => b.kind === "step")) await deps.refresh();
}

/** Does `text` name `b`, as itself or by a glob its new name is not in? */
const names = (text: string, b: { name: string; to: string }): boolean =>
  new RegExp(`(?<![\\w./-])${b.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`).test(text) ||
  (text.match(/[\w@./*-]*\*[\w@./*-]*/g) ?? []).some((g) => globToRegExp(g).test(b.name) && !globToRegExp(g).test(b.to));

/** A step file shares its folder's helpers by a relative import, which names
 *  no step: while another step of the folder stays, so does this one. */
const besides = (key: string, b: { kind: string; name: string }): boolean =>
  b.kind === "step" && b.name.includes("/") && key.startsWith("step:") && dirname(key.slice("step:".length)) === dirname(b.name);

async function moveWorkflow(deps: AppPublisherDeps, from: string, to: string, sent: string): Promise<void> {
  const { workspace } = deps;
  const meta = (await workspace.getWorkflowMetadata(from))!;
  let live: string | undefined;
  for (const v of Object.keys(meta.versions).sort(versionLabelOrder)) {
    const text = v === meta.active ? sent : stampWorkflowName(await workspace.getWorkflowSource(from, v), to);
    if (text === null) continue;
    const info = meta.versions[v]!;
    const made = await workspace.publishWorkflowByContent(to, text, info.description, meta.category, meta.publisher, { publishedAt: info.createdAt, ...workflowProvenance(info) });
    if (v === meta.active) live = made.version;
  }
  if (live) await workspace.setActiveVersion(to, live);
  if (meta.owner) await workspace.setWorkflowOwner(to, meta.owner);
  if (meta.maxRunCostUsd !== undefined) await workspace.setWorkflowRunCap(to, meta.maxRunCostUsd);
  if (meta.disabled) await workspace.setWorkflowDisabled(to, true);
  await deps.automations.move(from, to);
  await deps.runs.moveRuns?.(from, to);
  await workspace.deleteWorkflow(from);
}

async function moveStep(deps: AppPublisherDeps, from: string, to: string, sent: string): Promise<void> {
  const { workspace } = deps;
  const meta = (await workspace.getStepMetadata(from))!;
  let live: string | undefined;
  for (const v of Object.keys(meta.versions).sort(versionLabelOrder)) {
    const text = v === meta.active ? sent : stampStepType(await readFile((await workspace.materializeStepVersion(from, v)).path, "utf-8"), from, to);
    if (text === null) continue;
    const info = meta.versions[v]!;
    const made = await workspace.publishStep(to, text, info.description, meta.publisher, { publishedAt: info.createdAt, ...publishedBy(info), ...(info.source ? { source: info.source } : {}) });
    if (v === meta.active) live = made.version;
  }
  if (live) await workspace.setActiveStepVersion(to, live);
  await workspace.deleteStep(from);
}
