/**
 * AN APP'S SHARED DATA (plans/downloaded-apps.md §1). An app that says
 * `data: { shared: true }` has one set of data, the same for everyone who has
 * it. Where that set is kept follows from where the app came from: on a strut
 * started with `STRUT_SHARED_DATA=home` (a person's own, which Peel runs), an
 * app followed from a linked server keeps it THERE. Any other app, and any
 * strut without the setting, keeps it here, as every app always has.
 *
 * What goes there is the app's tables (`sqlite/*`) and the files of its jobs
 * (`job/upload`, `delete-upload`, `list`, `get`, `read`, `file`). Each of
 * those steps asks here first, whoever called it: a page, a run the app
 * started, or an agent that names the app. The call is
 * then made on that server's own copy of the app (./app-calls.ts), as this
 * person there: its version's grants hold, and `:actor` is their name there.
 * Runs, models, secrets and `app/state` stay here.
 *
 * A DRAFT keeps its data here: a preview, or a version newer than the live
 * one. It may need tables the server does not have, and it never writes to
 * everyone's data. The job a run is working in is here too: its folder is.
 *
 * Nothing is ever saved here in the place of a server that does not answer:
 * the call fails and says so, so there are never two sets to join.
 */
import type { PeerFetchInit, PeerInfo } from "../peers.js";
import { APP_NAMESPACE } from "../session-store.js";
import { PeerAnswered, Unreached, createAppCalls, type AppAnswer, type AppCalls } from "./app-calls.js";
import type { AppDatabases } from "./data.js";
import { isPreviewLabel } from "./files.js";
import type { AppManifest } from "./manifest.js";

/** STRUT_SHARED_DATA: `home` keeps a followed app's shared data on the server it came from. */
export function sharedDataMode(value: string | undefined): "home" | undefined {
  return value === "home" ? value : undefined;
}

/** How long the version a server has live is taken as read. */
export const LIVE_THERE_MS = 60_000;

/** The calls that only read: asked once more when no answer came. */
const READS: ReadonlySet<string> = new Set(["sqlite/query", "job/list", "job/get", "job/read", "job/file"]);

/** An app, at the version the call is for (absent: its live one). */
export interface AppAt {
  name: string;
  version?: string;
}

/** `ctx.services.sharedData`: set where a followed app's data may be kept elsewhere. */
export interface SharedData {
  /** The linked server `app`'s data is kept on, or undefined: here. */
  home(app: AppAt): Promise<string | undefined>;
  /** The app the job `id` is of (`app/<name>/…`), or undefined. */
  appOfJob(id: string): Promise<string | undefined>;
  /** Make one call where `app`'s data is kept, as `person`; undefined when
   *  that is here. Throws what the person is told. */
  call(app: AppAt, type: string, config: Record<string, unknown>, person?: string): Promise<{ output: unknown } | undefined>;
}

export interface SharedDataDeps {
  manifestOf(name: string): Promise<{ version: string; manifest: AppManifest; package?: string } | null>;
  /** The linked server a package here is followed from. */
  followedFrom(pkg: string): Promise<string | undefined>;
  /** The linked servers as `person` reaches them: their own link, else this strut's. */
  peers(person: string | undefined): { list(): Promise<PeerInfo[]>; fetch(peer: string, path: string, init?: PeerFetchInit): Promise<Response> };
  now?: () => number;
}

const numberOf = (version: string): number => Number(/^v(\d+)$/.exec(version)?.[1] ?? 0);

export function createSharedData(deps: SharedDataDeps): SharedData {
  const now = deps.now ?? (() => Date.now());
  // Per person: an identity is read, and the calls made, with their link.
  const calls = new Map<string, AppCalls>();
  const callsOf = (person: string | undefined): AppCalls => {
    let c = calls.get(person ?? "");
    if (!c) calls.set(person ?? "", (c = createAppCalls({ fetch: (peer, path, init) => deps.peers(person).fetch(peer, path, init) })));
    return c;
  };
  const live = new Map<string, { version: string; at: number }>();

  const home: SharedData["home"] = async ({ name, version }) => {
    if (version && isPreviewLabel(version)) return undefined;
    const here = await deps.manifestOf(name).catch(() => null);
    if (!here?.package || !here.manifest.data?.shared) return undefined;
    if (version && numberOf(version) > numberOf(here.version)) return undefined;
    return deps.followedFrom(here.package);
  };

  /** One call there, on the version they have live. */
  const callThere = async (peer: string, app: string, type: string, config: Record<string, unknown>, person: string | undefined): Promise<AppAnswer> => {
    const c = callsOf(person);
    const key = `${person ?? ""}\n${peer}\n${app}`;
    const kept = live.get(key);
    let version = kept && now() - kept.at < LIVE_THERE_MS ? kept.version : undefined;
    const known = !!version;
    if (!version) {
      const listed = (await (await c.reply(peer, "/apps")).json()) as { apps?: Array<{ name?: unknown; activeVersion?: unknown }> };
      const active = listed.apps?.find((a) => a.name === app)?.activeVersion;
      if (typeof active !== "string" || !active) throw new NotThere();
      live.set(key, { version: (version = active), at: now() });
    }
    const out = await c.call({ peer, app, version }, { type, config });
    // The version went since it was read, so nothing ran: read again, once.
    if (!known || !("error" in out) || !(out.status === 404 || /^step_run: no app /.test(out.error))) return out;
    live.delete(key);
    return callThere(peer, app, type, config, person);
  };

  return {
    home,

    async appOfJob(id) {
      if (!id.startsWith(APP_NAMESPACE)) return undefined;
      const parts = id.slice(APP_NAMESPACE.length).split("/");
      for (let n = parts.length - 1; n > 0; n--) {
        const name = parts.slice(0, n).join("/");
        if (await deps.manifestOf(name).catch(() => null)) return name;
      }
      return undefined;
    },

    async call(app, type, config, person) {
      const peer = await home(app);
      if (!peer) return undefined;
      const record = (await deps.peers(person).list()).find((p) => p.id === peer);
      const server = record?.label ?? peer;
      const relink = `Link ${server} again to see this app's data`;
      if (!record) throw new Error(relink);
      const once = (): Promise<AppAnswer> =>
        callThere(peer, app.name, type, config, person).catch((err: unknown) => {
          if (err instanceof Unreached) return { error: err.message, unreachable: true as const };
          if (err instanceof PeerAnswered) return { error: err.message, status: err.status };
          throw err instanceof NotThere ? new Error(`Ask an admin to add this app to ${server}`) : err;
        });
      let out = await once();
      if ("error" in out && out.unreachable && READS.has(type)) out = await once();
      if (!("error" in out)) return { output: out.result };
      if (out.unreachable) throw new Error(`Can't reach ${server}`, { cause: out.error });
      if (out.status === 401) throw new Error(relink, { cause: out.error });
      // A change made here and not committed yet may name a table or column only it has.
      const newer = /no such (table|column)/.test(out.error) ? ` (on ${server}, which runs its own version of this app: a change to its tables made here arrives there with Commit…)` : "";
      throw new Error(`${out.error}${newer}`);
    },
  };
}

/** The linked server has no such app, or shows this person none. */
class NotThere extends Error {}

/** The apps' databases as every step holds them: a file opened by hand is
 *  refused for an app whose data is kept elsewhere, where it would save here
 *  with nobody noticing. The `sqlite/*` steps say which version they are for. */
export function databasesBeside(dbs: AppDatabases, shared: SharedData): AppDatabases {
  return {
    ...dbs,
    async open(app, version) {
      const peer = await shared.home({ name: app, ...(version ? { version } : {}) });
      if (peer) throw new Error(`${app} keeps its data on ${peer}: use sqlite/query, sqlite/exec or sqlite/batch, which reach it there`);
      return dbs.open(app);
    },
  };
}
